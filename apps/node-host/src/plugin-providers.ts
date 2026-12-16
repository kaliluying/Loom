import { InvalidArgumentError } from "./errors.js";
import { parseStrictJson } from "./json.js";
import { deleteProviderModelCache } from "./provider-models.js";
import {
  queueProviderSecretCleanup,
  rowToProtoProvider,
  withProviderWrite,
  type ProtoProviderRecord,
} from "./provider-secrets.js";
import { isPlainRecord, readStringField } from "./rpc-fields.js";
import { type NodeSecretStore, secretRefForProvider, secretRefForProviderOauth } from "./secrets.js";
import { readNullableString, readString, type DbRow, type NodeHostStore } from "./store.js";

const MAX_PROVIDER_ID_LENGTH = 128;
const MAX_PLUGIN_DECLARATION_ID_LENGTH = 64;
const DEFAULT_AUTH_KIND = "api_key_and_base_url";

export type ProtoSyncPluginProvidersResponse = { providers: ProtoProviderRecord[] };

export type PluginProviderDeclarationInput = {
  id: string;
  name: string;
  vendorKey?: string;
  baseUrl?: string;
  apiStyle?: string;
  authKind?: string;
  modelsJson?: string;
  defaultModelId?: string;
  configJson?: string;
};

type NormalizedPluginDeclaration = {
  name: string;
  vendorKey: string;
  baseUrl: string;
  apiStyle: string;
  authKind: string;
  modelsJson: string;
  defaultModelId: string;
  configJson: string;
};

function validatePluginDeclarations(
  pluginId: string,
  providers: readonly unknown[],
): Map<string, NormalizedPluginDeclaration> {
  const desired = new Map<string, NormalizedPluginDeclaration>();
  for (const item of providers) {
    if (!isPlainRecord(item)) {
      throw new InvalidArgumentError("INVALID_ARGUMENT: provider declaration is invalid");
    }
    const declarationId = readStringField(item, "id").trim();
    if (!declarationId || declarationId.length > MAX_PLUGIN_DECLARATION_ID_LENGTH) {
      throw new InvalidArgumentError("INVALID_ARGUMENT: provider declaration id is invalid");
    }
    const rowId = `plugin:${pluginId}:${declarationId}`;
    if (rowId.length > MAX_PROVIDER_ID_LENGTH) {
      throw new InvalidArgumentError("INVALID_ARGUMENT: provider declaration id is too long");
    }
    const name = readStringField(item, "name").trim();
    if (!name) {
      throw new InvalidArgumentError("INVALID_ARGUMENT: provider declaration name is required");
    }
    const rawModelsJson = readStringField(item, "modelsJson") || "[]";
    let models: unknown;
    try {
      models = parseStrictJson(rawModelsJson);
    } catch {
      throw new InvalidArgumentError("INVALID_ARGUMENT: provider declaration models are invalid");
    }
    if (!Array.isArray(models) || models.length === 0) {
      throw new InvalidArgumentError(
        "INVALID_ARGUMENT: provider declaration needs at least one model",
      );
    }
    desired.set(rowId, {
      name,
      vendorKey: readStringField(item, "vendorKey") || "custom",
      baseUrl: readStringField(item, "baseUrl") || "",
      apiStyle: readStringField(item, "apiStyle") || "",
      authKind: readStringField(item, "authKind") || DEFAULT_AUTH_KIND,
      modelsJson: rawModelsJson,
      defaultModelId: readStringField(item, "defaultModelId") || "",
      configJson: readStringField(item, "configJson") || "{}",
    });
  }
  return desired;
}

/** Materialize one plugin's declared providers, preserving existing OAuth credentials and headers. */
export function syncPluginProviders(
  store: NodeHostStore,
  secretStore: NodeSecretStore,
  input: {
    pluginId: string;
    providers: readonly PluginProviderDeclarationInput[];
    enabled?: boolean;
    deleteAll?: boolean;
  },
): ProtoSyncPluginProvidersResponse {
  const pluginId = input.pluginId.trim();
  if (!pluginId) {
    throw new InvalidArgumentError("INVALID_ARGUMENT: pluginId is required");
  }
  const desired = validatePluginDeclarations(pluginId, input.providers);
  const enabledInt = (input.enabled ?? true) ? 1 : 0;
  const deleteAll = input.deleteAll === true;
  const now = store.nowMs();

  return withProviderWrite(store, secretStore, () => {
    const rows = store.withImmediateTransaction(() => {
      const existing = new Map<string, DbRow>();
      for (const row of store.queryAll("SELECT * FROM providers WHERE owner_plugin_id = ?", pluginId)) {
        existing.set(readString(row, "id"), row);
      }

      for (const [rowId, row] of existing) {
        if (deleteAll || !desired.has(rowId)) {
          queueProviderSecretCleanup(
            store,
            readNullableString(row, "secret_ref"),
            secretRefForProvider(rowId),
            secretRefForProviderOauth(rowId),
          );
          store.db.prepare("DELETE FROM providers WHERE id = ?").run(rowId);
          deleteProviderModelCache(store, rowId);
        }
      }

      if (!deleteAll) {
        const insertStmt = store.db.prepare(
          `INSERT INTO providers (
             id, name, vendor_key, base_url, api_style, auth_kind,
             secret_ref, models_json, default_model_id, config_json,
             enabled, owner_plugin_id, created_at_ms, updated_at_ms
           ) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?)`,
        );
        const updateStmt = store.db.prepare(
          `UPDATE providers SET
             name = ?, vendor_key = ?, base_url = ?, api_style = ?,
             auth_kind = ?, models_json = ?, default_model_id = ?,
             config_json = ?, enabled = ?, updated_at_ms = ?
           WHERE id = ?`,
        );

        for (const [rowId, decl] of desired) {
          const current = existing.get(rowId);
          if (!current) {
            insertStmt.run(
              rowId,
              decl.name,
              decl.vendorKey,
              decl.baseUrl,
              decl.apiStyle,
              decl.authKind,
              decl.modelsJson,
              decl.defaultModelId,
              decl.configJson,
              enabledInt,
              pluginId,
              now,
              now,
            );
            continue;
          }
          updateStmt.run(
            decl.name,
            decl.vendorKey,
            decl.baseUrl,
            decl.apiStyle,
            decl.authKind,
            decl.modelsJson,
            decl.defaultModelId,
            decl.configJson,
            enabledInt,
            now,
            rowId,
          );
          if (
            readNullableString(current, "base_url") !== decl.baseUrl ||
            readNullableString(current, "api_style") !== decl.apiStyle
          ) {
            deleteProviderModelCache(store, rowId);
          }
        }
      }

      return store.queryAll("SELECT * FROM providers WHERE owner_plugin_id = ? ORDER BY id ASC", pluginId);
    });

    return {
      providers: rows.map((row) => rowToProtoProvider(store, secretStore, row)),
    };
  });
}
