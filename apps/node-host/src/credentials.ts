import { createHash } from "node:crypto";
import { dirname } from "node:path";
import {
  FailedPreconditionError,
  InvalidArgumentError,
  NotFoundError,
  PermissionDeniedError,
} from "./errors.js";
import type { HostControlModule } from "./rpc-registry.js";
import { NodeSecretStore, secretRefForCredential } from "./secrets.js";
import { ensureActiveSession } from "./sessions.js";
import { readNullableString, readNumber, readString, type DbRow, type NodeHostStore } from "./store.js";

const PROVIDER_SECRET_CLEANUP_NS = "internal.provider_secret_cleanup";
const MAX_CREDENTIAL_ID_LENGTH = 256;
const ALLOWED_CREDENTIAL_TYPES = new Set(["user", "mcp", "plugin"]);

export type ProtoSecretResponse = { ok: boolean; has: boolean; value: string };
export type ProtoCredentialRecord = {
  credentialId: string;
  credentialType: string;
  purpose: string;
  secretRef: string;
  hasSecret: boolean;
  description: string;
  createdAtMs: number;
  updatedAtMs: number;
};
export type ProtoCredentialResponse = { credential?: ProtoCredentialRecord; found: boolean };
export type ProtoCredentialsResponse = { credentials: ProtoCredentialRecord[] };
export type ProtoDeleteCredentialResponse = { ok: boolean };
export type ProtoResolveCredentialResponse = {
  credentialId: string;
  credentialType: string;
  purpose: string;
  secretValue: string;
};

type ResolveOutcome =
  | { ok: true; response: ProtoResolveCredentialResponse }
  | { ok: false; error: Error };

function readStringField(obj: unknown, key: string, fallback = ""): string {
  if (obj === null || typeof obj !== "object" || Array.isArray(obj)) return fallback;
  const value = Object.getOwnPropertyDescriptor(obj, key)?.value;
  return typeof value === "string" ? value : fallback;
}

function readNumberField(obj: unknown, key: string, fallback = 0): number {
  if (obj === null || typeof obj !== "object" || Array.isArray(obj)) return fallback;
  const value = Object.getOwnPropertyDescriptor(obj, key)?.value;
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function isProviderSecretCleanupPending(store: NodeHostStore, secretRef: string): boolean {
  return (
    store.queryOne(
      "SELECT 1 FROM kv WHERE ns = ? AND key = ?",
      PROVIDER_SECRET_CLEANUP_NS,
      secretRef,
    ) !== null
  );
}

function rowToProtoCredential(secretStore: NodeSecretStore, row: DbRow): ProtoCredentialRecord {
  const secretRef = readString(row, "secret_ref");
  return {
    credentialId: readString(row, "id"),
    credentialType: readString(row, "credential_type", "user") || "user",
    purpose: readString(row, "purpose"),
    secretRef,
    hasSecret: Boolean(secretRef && secretStore.has(secretRef)),
    description: readString(row, "description"),
    createdAtMs: readNumber(row, "created_at_ms"),
    updatedAtMs: readNumber(row, "updated_at_ms"),
  };
}

function verifyTurnLeaseForCredential(
  store: NodeHostStore,
  sessionId: string,
  turnId: string,
  runtimeGeneration: number,
  owner: string,
  leaseToken: string,
): { expired: boolean } {
  const row = store.queryOne("SELECT * FROM turns WHERE id = ? AND session_id = ?", turnId, sessionId);
  if (!row) throw new NotFoundError("turn not found");
  if (readNullableString(row, "task_id")) throw new PermissionDeniedError("TURN_TASK");
  const status = readString(row, "status");
  if (status === "interrupted") throw new PermissionDeniedError("TURN_INTERRUPTED");
  if (status === "cancellation_requested") throw new PermissionDeniedError("TURN_CANCELLED");
  if (status !== "running") throw new PermissionDeniedError("TURN_TERMINAL");
  if (readNumber(row, "runtime_generation") !== runtimeGeneration) {
    throw new PermissionDeniedError("RUNTIME_GENERATION");
  }
  if (readString(row, "owner") !== owner) throw new PermissionDeniedError("TURN_OWNER");
  if (readString(row, "lease_token") !== leaseToken) throw new PermissionDeniedError("TURN_LEASE");
  if (store.nowMs() < readNumber(row, "lease_expires_at_ms")) return { expired: false };

  const now = store.nowMs();
  store.db
    .prepare("UPDATE turns SET status = 'interrupted', error_code = 'lease_expired', updated_at_ms = ? WHERE id = ?")
    .run(now, turnId);
  for (const task of store.queryAll(
    "SELECT id, parent_tool_call_id, runtime_generation FROM tasks WHERE turn_id = ? AND status IN ('running', 'cancellation_requested')",
    turnId,
  )) {
    const id = readString(task, "id");
    store.db
      .prepare("UPDATE tasks SET status = 'interrupted', error_code = 'lease_expired' WHERE id = ?")
      .run(id);
    store.appendEvent("task.interrupted", sessionId, {
      taskId: id,
      turnId,
      parentToolCallId: readString(task, "parent_tool_call_id"),
      status: "interrupted",
      runtimeGeneration: readNumber(task, "runtime_generation"),
    });
  }
  const payload: Record<string, unknown> = {
    turnId,
    status: "interrupted",
    reason: "lease_expired",
    runtimeGeneration: readNumber(row, "runtime_generation"),
  };
  const taskId = readNullableString(row, "task_id");
  if (taskId) payload.taskId = taskId;
  store.appendEvent("turn.interrupted", sessionId, payload);
  return { expired: true };
}

function denyResolve(
  store: NodeHostStore,
  auditBase: Record<string, unknown> & { sessionId: string },
  reason: string,
  error: Error,
): ResolveOutcome {
  if (auditBase.sessionId) {
    store.appendEvent("audit.credential.resolved", auditBase.sessionId, {
      ...auditBase,
      decision: "denied",
      secretLength: 0,
      secretHash: "",
      reason,
    });
  }
  return { ok: false, error };
}

/** Store an encrypted secret value by reference. */
export function setSecret(
  store: NodeHostStore,
  secretStore: NodeSecretStore,
  input: { secretRef: string; value: string },
): ProtoSecretResponse {
  if (!input.secretRef) throw new InvalidArgumentError("secret_ref required");
  const pending = isProviderSecretCleanupPending(store, input.secretRef);
  secretStore.set(input.secretRef, input.value, pending);
  if (pending) {
    store.withImmediateTransaction(() => {
      store.db
        .prepare("DELETE FROM kv WHERE ns = ? AND key = ?")
        .run(PROVIDER_SECRET_CLEANUP_NS, input.secretRef);
    });
  }
  return { ok: true, has: true, value: "" };
}

/** Delete an encrypted secret value by reference. */
export function deleteSecret(
  secretStore: NodeSecretStore,
  input: { secretRef: string },
): ProtoSecretResponse {
  if (!input.secretRef) throw new InvalidArgumentError("secret_ref required");
  secretStore.delete(input.secretRef);
  return { ok: true, has: false, value: "" };
}

/** Check whether a secret record exists for `secretRef`. */
export function hasSecret(
  store: NodeHostStore,
  secretStore: NodeSecretStore,
  input: { secretRef: string },
): ProtoSecretResponse {
  if (!input.secretRef) throw new InvalidArgumentError("secret_ref required");
  const has =
    !isProviderSecretCleanupPending(store, input.secretRef) && secretStore.has(input.secretRef);
  return { ok: false, has, value: "" };
}

/** Decrypt and return a secret value for `secretRef`, or `{ has: false, value: "" }`. */
export function getSecret(
  store: NodeHostStore,
  secretStore: NodeSecretStore,
  input: { secretRef: string },
): ProtoSecretResponse {
  if (!input.secretRef) throw new InvalidArgumentError("secret_ref required");
  if (isProviderSecretCleanupPending(store, input.secretRef)) {
    return { ok: false, has: false, value: "" };
  }
  const value = secretStore.get(input.secretRef);
  return { ok: false, has: value !== null, value: value ?? "" };
}

/** Create or update a credential metadata row and optionally encrypt its secret value. */
export function setCredential(
  store: NodeHostStore,
  secretStore: NodeSecretStore,
  input: {
    credentialId: string;
    credentialType: string;
    purpose: string;
    secretValue: string;
    description: string;
  },
): ProtoCredentialResponse {
  const id = input.credentialId;
  if (!id || id.length > MAX_CREDENTIAL_ID_LENGTH) {
    throw new InvalidArgumentError("credential id must contain 1 to 256 characters");
  }
  const credentialType = input.credentialType || "user";
  if (!ALLOWED_CREDENTIAL_TYPES.has(credentialType)) {
    throw new InvalidArgumentError("credential_type must be user, mcp, or plugin");
  }
  const ref = secretRefForCredential(credentialType, id, input.purpose);

  const credential = store.withImmediateTransaction(() => {
    if (input.secretValue) secretStore.set(ref, input.secretValue);
    const now = store.nowMs();
    const existing = store.queryOne("SELECT id FROM credentials WHERE id = ?", id);
    if (existing) {
      store.db
        .prepare(
          "UPDATE credentials SET credential_type = ?, purpose = ?, secret_ref = ?, description = ?, updated_at_ms = ? WHERE id = ?",
        )
        .run(credentialType, input.purpose, ref, input.description, now, id);
    } else {
      store.db
        .prepare(
          "INSERT INTO credentials(id, credential_type, purpose, secret_ref, description, created_at_ms, updated_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?)",
        )
        .run(id, credentialType, input.purpose, ref, input.description, now, now);
    }
    const updated = store.queryOne("SELECT * FROM credentials WHERE id = ?", id);
    if (!updated) throw new NotFoundError("credential not found");
    return rowToProtoCredential(secretStore, updated);
  });
  return { credential, found: true };
}

/** Fetch one credential metadata record by ID without returning its secret value. */
export function getCredential(
  store: NodeHostStore,
  secretStore: NodeSecretStore,
  credentialId: string,
): ProtoCredentialResponse {
  const row = store.queryOne("SELECT * FROM credentials WHERE id = ?", credentialId);
  if (!row) return { found: false };
  return { credential: rowToProtoCredential(secretStore, row), found: true };
}

/** Delete a credential metadata row and its encrypted secret file if present. */
export function deleteCredential(
  store: NodeHostStore,
  secretStore: NodeSecretStore,
  credentialId: string,
): ProtoDeleteCredentialResponse {
  const ok = store.withImmediateTransaction(() => {
    const row = store.queryOne("SELECT secret_ref FROM credentials WHERE id = ?", credentialId);
    if (!row) return false;
    const ref = readString(row, "secret_ref");
    if (ref) secretStore.delete(ref);
    store.db.prepare("DELETE FROM credentials WHERE id = ?").run(credentialId);
    return true;
  });
  return { ok };
}

/** List stored credential metadata records ordered by `created_at_ms ASC`. */
export function listCredentials(
  store: NodeHostStore,
  secretStore: NodeSecretStore,
  credentialType: string,
): ProtoCredentialsResponse {
  const rows = credentialType
    ? store.queryAll(
        "SELECT * FROM credentials WHERE credential_type = ? ORDER BY created_at_ms ASC",
        credentialType,
      )
    : store.queryAll("SELECT * FROM credentials ORDER BY created_at_ms ASC");
  return { credentials: rows.map((row) => rowToProtoCredential(secretStore, row)) };
}

/** Authorize a principal/session/lease and resolve a decrypted credential value with redacted auditing. */
export function resolveCredential(
  store: NodeHostStore,
  secretStore: NodeSecretStore,
  input: {
    sessionId: string;
    credentialId: string;
    purpose: string;
    turnId: string;
    runtimeGeneration: number;
    owner: string;
    leaseToken: string;
    principal: string;
  },
): ProtoResolveCredentialResponse {
  const principal = input.principal || "electron-main";
  const isMcp = principal.startsWith("mcp:");
  const isPlugin = principal.startsWith("plugin:");

  const outcome = store.withImmediateTransaction<ResolveOutcome>(() => {
    const base = {
      principal,
      sessionId: input.sessionId,
      credentialId: input.credentialId,
      purpose: input.purpose,
    };
    if (principal !== "electron-main" && principal !== "agent-runtime" && !isMcp && !isPlugin) {
      return denyResolve(store, base, "unauthorized_principal", new PermissionDeniedError("unauthorized principal"));
    }
    if (input.sessionId) ensureActiveSession(store, input.sessionId);
    if (input.turnId) {
      const lease = verifyTurnLeaseForCredential(
        store,
        input.sessionId,
        input.turnId,
        input.runtimeGeneration,
        input.owner,
        input.leaseToken,
      );
      if (lease.expired) return { ok: false, error: new PermissionDeniedError("LEASE_EXPIRED") };
    }

    const row = store.queryOne("SELECT * FROM credentials WHERE id = ?", input.credentialId);
    if (!row) {
      return denyResolve(store, base, "credential_not_found", new NotFoundError("credential not found"));
    }

    const credType = readString(row, "credential_type", "user") || "user";
    const effectivePurpose = input.purpose || readString(row, "purpose");
    const typed = { ...base, credentialType: credType, purpose: effectivePurpose };

    if ((isMcp && credType !== "mcp") || (isPlugin && credType !== "plugin")) {
      return denyResolve(
        store,
        typed,
        "unauthorized_principal_for_user_credential",
        new PermissionDeniedError("unauthorized principal for user credential"),
      );
    }

    const requiredCap = `credentials.${credType}`;
    const granted =
      !input.sessionId ||
      store.queryOne(
        "SELECT 1 FROM capability_grants WHERE session_id = ? AND capability = ? AND capability_class = ? AND revoked = 0 LIMIT 1",
        input.sessionId,
        requiredCap,
        requiredCap,
      ) !== null;
    if (!granted) {
      return denyResolve(
        store,
        typed,
        `missing_capability_${requiredCap}`,
        new PermissionDeniedError(`capability ${requiredCap} not granted`),
      );
    }

    const secretRef = readString(row, "secret_ref");
    const secretValue = secretRef ? secretStore.get(secretRef) : null;
    if (!secretValue) {
      return denyResolve(
        store,
        typed,
        "secret_missing",
        new FailedPreconditionError("CREDENTIAL_SECRET_MISSING"),
      );
    }

    if (input.sessionId) {
      store.appendEvent("audit.credential.resolved", input.sessionId, {
        ...typed,
        decision: "allowed",
        secretLength: [...secretValue].length,
        secretHash: createHash("sha256").update(secretValue, "utf8").digest("hex"),
      });
    }
    return {
      ok: true,
      response: { credentialId: input.credentialId, credentialType: credType, purpose: effectivePurpose, secretValue },
    };
  });

  if (!outcome.ok) throw outcome.error;
  return outcome.response;
}

/** Register the 9 encrypted Secret and Credential RPCs on `HostControlRegistry`. */
export const registerCredentialsModule: HostControlModule = (registry, context) => {
  registry.registerCapability("credentials.user");
  registry.registerCapability("credentials.mcp");
  registry.registerCapability("credentials.plugin");

  let secretStore: NodeSecretStore | null = null;
  const getStore = (): NodeSecretStore => {
    if (!secretStore) secretStore = new NodeSecretStore(dirname(context.store.dbPath));
    return secretStore;
  };

  registry.registerUnary("SetSecret", (req) =>
    setSecret(context.store, getStore(), { secretRef: readStringField(req, "secretRef"), value: readStringField(req, "value") }),
  );
  registry.registerUnary("DeleteSecret", (req) =>
    deleteSecret(getStore(), { secretRef: readStringField(req, "secretRef") }),
  );
  registry.registerUnary("HasSecret", (req) =>
    hasSecret(context.store, getStore(), { secretRef: readStringField(req, "secretRef") }),
  );
  registry.registerUnary("GetSecret", (req) =>
    getSecret(context.store, getStore(), { secretRef: readStringField(req, "secretRef") }),
  );
  registry.registerUnary("SetCredential", (req) =>
    setCredential(context.store, getStore(), {
      credentialId: readStringField(req, "credentialId"),
      credentialType: readStringField(req, "credentialType"),
      purpose: readStringField(req, "purpose"),
      secretValue: readStringField(req, "secretValue"),
      description: readStringField(req, "description"),
    }),
  );
  registry.registerUnary("GetCredential", (req) =>
    getCredential(context.store, getStore(), readStringField(req, "credentialId")),
  );
  registry.registerUnary("DeleteCredential", (req) =>
    deleteCredential(context.store, getStore(), readStringField(req, "credentialId")),
  );
  registry.registerUnary("ListCredentials", (req) =>
    listCredentials(context.store, getStore(), readStringField(req, "credentialType")),
  );
  registry.registerUnary("ResolveCredential", (req) =>
    resolveCredential(context.store, getStore(), {
      sessionId: readStringField(req, "sessionId"),
      credentialId: readStringField(req, "credentialId"),
      purpose: readStringField(req, "purpose"),
      turnId: readStringField(req, "turnId"),
      runtimeGeneration: readNumberField(req, "runtimeGeneration", 0),
      owner: readStringField(req, "owner"),
      leaseToken: readStringField(req, "leaseToken"),
      principal: readStringField(req, "principal"),
    }),
  );
};
