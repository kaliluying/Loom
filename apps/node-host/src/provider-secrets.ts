import { createHash } from "node:crypto";
import { FailedPreconditionError, NotFoundError, PermissionDeniedError } from "./errors.js";
import {
  type NodeSecretStore,
  PROVIDER_SECRET_CLEANUP_NS,
  secretRefForProvider,
  secretRefForProviderOauth,
} from "./secrets.js";
import { ensureActiveSession } from "./sessions.js";
import {
  readNullableString,
  readNumber,
  readString,
  type DbRow,
  type NodeHostStore,
} from "./store.js";
import { verifyTurnLeaseLocked } from "./turn-leases.js";

const DEFAULT_AUTH_KIND = "api_key_and_base_url";

export type ProtoProviderRecord = {
  id: string;
  name: string;
  vendorKey: string;
  baseUrl: string;
  apiStyle: string;
  authKind: string;
  secretRef: string;
  hasSecret: boolean;
  modelsJson: string;
  defaultModelId: string;
  configJson: string;
  enabled: boolean;
  createdAtMs: number;
  updatedAtMs: number;
  ownerPluginId: string;
  hasOauth: boolean;
};

export type ProtoProviderResponse = {
  provider?: ProtoProviderRecord;
  found: boolean;
};

export type ProtoResolveProviderSecretResponse = {
  providerId: string;
  secretValue: string;
  authKind: string;
  baseUrl: string;
  apiStyle: string;
};

type ResolveOutcome =
  | { ok: true; response: ProtoResolveProviderSecretResponse }
  | { ok: false; error: Error };

/** Return whether `secretRef` currently has a pending cleanup tombstone in `kv`. */
export function isProviderSecretCleanupPending(store: NodeHostStore, secretRef: string): boolean {
  return (
    store.queryOne(
      "SELECT 1 FROM kv WHERE ns = ? AND key = ?",
      PROVIDER_SECRET_CLEANUP_NS,
      secretRef,
    ) !== null
  );
}

/** Queue one or more non-empty secret references for durable post-commit deletion. */
export function queueProviderSecretCleanup(
  store: NodeHostStore,
  ...refs: Array<string | null | undefined>
): void {
  const stmt = store.db.prepare(
    "INSERT OR IGNORE INTO kv (ns, key, value_json, updated_at) VALUES (?, ?, 'true', ?)",
  );
  const now = store.nowMs();
  for (const ref of refs) {
    if (ref) stmt.run(PROVIDER_SECRET_CLEANUP_NS, ref, now);
  }
}

/** Remove `secretRef` from the pending provider secret cleanup queue. */
export function forgetProviderSecretCleanup(store: NodeHostStore, secretRef: string): void {
  store.db
    .prepare("DELETE FROM kv WHERE ns = ? AND key = ?")
    .run(PROVIDER_SECRET_CLEANUP_NS, secretRef);
}

/**
 * Reclaim any unreferenced provider secret files queued in `kv(PROVIDER_SECRET_CLEANUP_NS)`.
 * Mirrors `ProviderMixin._recover_provider_secrets`.
 */
export function recoverProviderSecrets(store: NodeHostStore, secretStore: NodeSecretStore): void {
  const probe = store.queryAll(
    "SELECT key FROM kv WHERE ns = ? LIMIT 1",
    PROVIDER_SECRET_CLEANUP_NS,
  );
  if (probe.length === 0) return;

  store.withImmediateTransaction(() => {
    const rows = store.queryAll(
      `SELECT key, EXISTS(SELECT 1 FROM providers WHERE secret_ref = kv.key) AS in_use
       FROM kv WHERE ns = ?`,
      PROVIDER_SECRET_CLEANUP_NS,
    );
    for (const row of rows) {
      const ref = readString(row, "key");
      const inUse = readNumber(row, "in_use", 0) !== 0;
      if (!inUse) {
        try {
          secretStore.delete(ref, true);
        } catch (error) {
          console.warn("deferred provider secret deletion failed:", error instanceof Error ? error.message : String(error));
          continue;
        }
      }
      forgetProviderSecretCleanup(store, ref);
    }
  });
}

/**
 * Persist a cleanup tombstone in SQLite before writing the encrypted file so an aborted
 * provider transaction can roll back cleanly without stranding orphaned secret files.
 */
export function stageProviderSecret(
  store: NodeHostStore,
  secretStore: NodeSecretStore,
  secretRef: string,
  secretValue: string,
): void {
  store.withImmediateTransaction(() => {
    queueProviderSecretCleanup(store, secretRef);
  });
  secretStore.set(secretRef, secretValue, true);
}

/** Execute a provider write operation and always run post-write secret cleanup recovery. */
export function withProviderWrite<T>(
  store: NodeHostStore,
  secretStore: NodeSecretStore,
  fn: () => T,
): T {
  try {
    return fn();
  } finally {
    try {
      recoverProviderSecrets(store, secretStore);
    } catch (error) {
      console.warn("post-write provider secret cleanup failed:", error instanceof Error ? error.message : String(error));
    }
  }
}

/** Project a `providers` table row to a `ProviderRecord`, matching Python `_provider_from_row`. */
export function rowToProtoProvider(
  store: NodeHostStore,
  secretStore: NodeSecretStore,
  row: DbRow,
): ProtoProviderRecord {
  const id = readString(row, "id");
  const authKind = readNullableString(row, "auth_kind") || DEFAULT_AUTH_KIND;
  const secretRef = readNullableString(row, "secret_ref") ?? "";
  let hasSecret = false;
  if (authKind !== "none" && secretRef) {
    try {
      hasSecret = Boolean(secretStore.has(secretRef) && secretStore.get(secretRef));
    } catch {
      hasSecret = false;
    }
  }
  const ownerPluginId = readNullableString(row, "owner_plugin_id") ?? "";
  let hasOauth = false;
  if (authKind === "oauth" && ownerPluginId) {
    const oauthRef = secretRefForProviderOauth(id);
    try {
      hasOauth = !isProviderSecretCleanupPending(store, oauthRef) && secretStore.has(oauthRef);
    } catch {
      hasOauth = false;
    }
  }
  return {
    id,
    name: readString(row, "name"),
    vendorKey: readNullableString(row, "vendor_key") || "custom",
    baseUrl: readNullableString(row, "base_url") ?? "",
    apiStyle: readNullableString(row, "api_style") ?? "",
    authKind,
    secretRef,
    hasSecret,
    modelsJson: readNullableString(row, "models_json") || "[]",
    defaultModelId: readNullableString(row, "default_model_id") ?? "",
    configJson: readNullableString(row, "config_json") || "{}",
    enabled: readNumber(row, "enabled", 1) !== 0,
    createdAtMs: readNumber(row, "created_at_ms", 0),
    updatedAtMs: readNumber(row, "updated_at_ms", 0),
    ownerPluginId,
    hasOauth,
  };
}

function providerApiKeyReference(store: NodeHostStore, row: DbRow): string | null {
  const storedRef = readNullableString(row, "secret_ref");
  if (storedRef) return storedRef;
  const legacyRef = secretRefForProvider(readString(row, "id"));
  return isProviderSecretCleanupPending(store, legacyRef) ? null : legacyRef;
}

function appendProviderAudit(
  store: NodeHostStore,
  sessionId: string,
  payload: Record<string, unknown>,
): void {
  if (sessionId) {
    store.appendEvent("audit.provider.secret", sessionId, payload);
  }
}

function denyResolve(
  store: NodeHostStore,
  base: Record<string, unknown> & { sessionId: string },
  reason: string,
  error: Error,
): ResolveOutcome {
  appendProviderAudit(store, base.sessionId, {
    ...base,
    decision: "denied",
    secretLength: 0,
    secretHash: "",
    reason,
  });
  return { ok: false, error };
}

/**
 * Authorize principal, optional active session, and optional active root turn lease,
 * then resolve and decrypt the provider secret with redacted `audit.provider.secret` logging.
 */
export function resolveProviderSecret(
  store: NodeHostStore,
  secretStore: NodeSecretStore,
  input: {
    sessionId: string;
    providerId: string;
    purpose: string;
    turnId: string;
    runtimeGeneration: number;
    owner: string;
    leaseToken: string;
    principal: string;
  },
): ProtoResolveProviderSecretResponse {
  const principal = input.principal || "electron-main";

  const outcome = store.withImmediateTransaction<ResolveOutcome>(() => {
    const auditBase = {
      principal,
      sessionId: input.sessionId,
      providerId: input.providerId,
      purpose: input.purpose || "",
    };
    if (principal !== "electron-main" && principal !== "agent-runtime") {
      return denyResolve(
        store,
        auditBase,
        "unauthorized_principal",
        new PermissionDeniedError("unauthorized principal"),
      );
    }
    if (input.sessionId) {
      try {
        ensureActiveSession(store, input.sessionId);
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error : new Error(String(error)) };
      }
    }
    if (input.turnId) {
      try {
        const lease = verifyTurnLeaseLocked(store, {
          sessionId: input.sessionId,
          turnId: input.turnId,
          runtimeGeneration: input.runtimeGeneration,
          owner: input.owner,
          leaseToken: input.leaseToken,
          forbidTaskTurn: true,
          createFenceError: (code) => new PermissionDeniedError(code),
        });
        if (!lease.ok) return { ok: false, error: lease.error };
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error : new Error(String(error)) };
      }
    }

    const row = store.queryOne("SELECT * FROM providers WHERE id = ?", input.providerId);
    if (!row) {
      return denyResolve(
        store,
        auditBase,
        "provider_not_found",
        new NotFoundError("provider not found"),
      );
    }

    const authKind = readNullableString(row, "auth_kind") || DEFAULT_AUTH_KIND;
    const baseUrl = readNullableString(row, "base_url") ?? "";
    const apiStyle = readNullableString(row, "api_style") ?? "";
    if (authKind === "none") {
      appendProviderAudit(store, input.sessionId, {
        ...auditBase,
        decision: "allowed",
        secretLength: 0,
        secretHash: "",
      });
      return {
        ok: true,
        response: { providerId: input.providerId, secretValue: "", authKind: "none", baseUrl, apiStyle },
      };
    }

    const secretRef = providerApiKeyReference(store, row);
    let secretValue: string | null = null;
    if (secretRef) {
      try {
        secretValue = secretStore.get(secretRef);
      } catch {
        secretValue = null;
      }
    }
    if (!secretValue) {
      return denyResolve(
        store,
        auditBase,
        "secret_missing",
        new FailedPreconditionError("PROVIDER_SECRET_MISSING"),
      );
    }

    appendProviderAudit(store, input.sessionId, {
      ...auditBase,
      decision: "allowed",
      secretLength: [...secretValue].length,
      secretHash: createHash("sha256").update(secretValue, "utf8").digest("hex"),
    });
    return {
      ok: true,
      response: { providerId: input.providerId, secretValue, authKind, baseUrl, apiStyle },
    };
  });

  if (!outcome.ok) throw outcome.error;
  return outcome.response;
}
