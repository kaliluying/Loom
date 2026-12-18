import { InvalidArgumentError, NotFoundError, PermissionDeniedError } from "./errors.js";
import { readNumberField, readStringField } from "./rpc-fields.js";
import type { HostControlModule } from "./rpc-registry.js";
import { ensureActiveSession, readSessionRow } from "./sessions.js";
import { readNumber, readString, type DbRow, type NodeHostStore } from "./store.js";

const ALLOWED_CAPABILITIES = new Set(["plugin.call", "credentials.plugin", "provider.register", "provider.oauth"]);

export type ProtoCapabilityGrant = { id: string; sessionId: string; projectRoot: string; capability: string; capabilityClass: string; revoked: boolean; createdAtMs: number };
export type ProtoPluginToolAdmission = { admitted: boolean; sessionId: string; pluginId: string; toolName: string; requiredCapability: string; pluginPrincipal: string; admissionId: string; eventRevision: number; errorCode: string };

function rowToGrant(row: DbRow): ProtoCapabilityGrant {
  const readAlias = (snake: string, camel: string): string => readString(row, snake) || readString(row, camel);
  const readNumberAlias = (snake: string, camel: string): number => readNumber(row, snake) || readNumber(row, camel);
  return {
    id: readAlias("id", "id"),
    sessionId: readAlias("session_id", "sessionId"),
    projectRoot: readAlias("project_root", "projectRoot"),
    capability: readAlias("capability", "capability"),
    capabilityClass: readAlias("capability_class", "capabilityClass"),
    revoked: readNumberAlias("revoked", "revoked") !== 0,
    createdAtMs: readNumberAlias("created_at_ms", "createdAtMs"),
  };
}

function resolveGrantProject(store: NodeHostStore, sessionId: string, projectRoot: string): string {
  const sessionRoot = readString(readSessionRow(store, sessionId), "project_root");
  if (!projectRoot) return sessionRoot;
  const canonicalRoot = store.canonicalProjectRoot(projectRoot);
  if (canonicalRoot !== sessionRoot) throw new PermissionDeniedError("capability grant project does not match session");
  return canonicalRoot;
}

export function grantCapability(store: NodeHostStore, input: { sessionId: string; projectRoot: string; capability: string; capabilityClass: string; idempotencyKey: string }): ProtoCapabilityGrant {
  if (!ALLOWED_CAPABILITIES.has(input.capability) || input.capability !== input.capabilityClass) throw new InvalidArgumentError("unsupported capability grant");
  const projectRoot = resolveGrantProject(store, input.sessionId, input.projectRoot);
  const requestHash = store.commandRequestHash(input.idempotencyKey, { operation: "GrantCapability", sessionId: input.sessionId, projectRoot, capability: input.capability, capabilityClass: input.capabilityClass });
  return store.withImmediateTransaction(() => {
    const previous = store.readIdempotentResult(input.idempotencyKey, requestHash);
    if (previous) return rowToGrant(previous);
    ensureActiveSession(store, input.sessionId);
    const id = store.generateId("grant");
    const createdAtMs = store.nowMs();
    store.db.prepare("INSERT INTO capability_grants(id, session_id, project_root, capability, capability_class, revoked, created_at_ms) VALUES (?, ?, ?, ?, ?, 0, ?)").run(id, input.sessionId, projectRoot, input.capability, input.capabilityClass, createdAtMs);
    const grant = { id, sessionId: input.sessionId, projectRoot, capability: input.capability, capabilityClass: input.capabilityClass, revoked: false, createdAtMs };
    store.writeIdempotentResult(input.idempotencyKey, requestHash, grant);
    return grant;
  });
}

export function revokeCapability(store: NodeHostStore, input: { sessionId: string; projectRoot: string; grantId: string }): ProtoCapabilityGrant {
  if (!input.grantId) throw new InvalidArgumentError("grant_id is required");
  const projectRoot = resolveGrantProject(store, input.sessionId, input.projectRoot);
  return store.withImmediateTransaction(() => {
    ensureActiveSession(store, input.sessionId);
    const row = store.queryOne("SELECT * FROM capability_grants WHERE id = ? AND session_id = ?", input.grantId, input.sessionId);
    if (!row) throw new NotFoundError("capability grant not found");
    if (readString(row, "project_root") !== projectRoot) throw new PermissionDeniedError("capability grant project does not match session");
    store.db.prepare("UPDATE capability_grants SET revoked = 1 WHERE id = ?").run(input.grantId);
    const updated = store.queryOne("SELECT * FROM capability_grants WHERE id = ?", input.grantId);
    if (!updated) throw new NotFoundError("capability grant not found");
    return rowToGrant(updated);
  });
}

export function admitPluginTool(store: NodeHostStore, input: { sessionId: string; pluginId: string; toolName: string; argumentsJson: string; turnId: string; runtimeGeneration: number; owner: string; leaseToken: string; principal: string; idempotencyKey: string; toolCallId: string }): ProtoPluginToolAdmission {
  const session = readSessionRow(store, input.sessionId);
  const pluginId = input.pluginId.trim();
  const toolName = input.toolName.trim();
  if (!pluginId || !toolName) throw new InvalidArgumentError("plugin_id and tool_name must be non-empty");
  const expectedPrincipal = input.turnId ? "agent-runtime" : "electron-main";
  if (input.principal && input.principal !== expectedPrincipal) throw new PermissionDeniedError("invalid tool principal");
  const requestHash = store.commandRequestHash(input.idempotencyKey, { operation: "AdmitPluginTool", sessionId: input.sessionId, pluginId, toolName, argumentsJson: input.argumentsJson, turnId: input.turnId, runtimeGeneration: input.runtimeGeneration, owner: input.owner, leaseToken: input.leaseToken, toolCallId: input.toolCallId });
  const previous = store.readIdempotentResult(input.idempotencyKey, requestHash);
  if (previous) return previous as unknown as ProtoPluginToolAdmission;
  const aliases = [
    ["plugin.call", "plugin.call"], ["plugin", "plugin.call"], ["plugin", "plugin"],
    ["plugin.call", "tools.plugin"], [`plugin.${pluginId}`, "plugin.call"], [`plugin.${pluginId}`, `plugin.${pluginId}`],
  ];
  const granted = aliases.some(([capability, capabilityClass]) => store.queryOne("SELECT 1 FROM capability_grants WHERE session_id = ? AND capability = ? AND capability_class = ? AND revoked = 0 LIMIT 1", input.sessionId, capability, capabilityClass) !== null);
  const pluginPrincipal = `plugin:${pluginId}`;
  if (!granted) {
    store.appendEvent("audit.plugin.denied", input.sessionId, { projectRoot: readString(session, "project_root"), principal: expectedPrincipal, capability: "plugin.call", pluginId, pluginPrincipal, toolName, toolCallId: input.toolCallId, reason: "capability plugin.call not granted" });
    throw new PermissionDeniedError("capability plugin.call not granted");
  }
  const admissionId = store.generateId("adm_plugin");
  const eventRevision = store.appendEvent("audit.plugin.call", input.sessionId, { projectRoot: readString(session, "project_root"), principal: expectedPrincipal, capability: "plugin.call", pluginId, pluginPrincipal, toolName, toolCallId: input.toolCallId, admissionId });
  const result: ProtoPluginToolAdmission = { admitted: true, sessionId: input.sessionId, pluginId, toolName, requiredCapability: "plugin.call", pluginPrincipal, admissionId, eventRevision, errorCode: "" };
  store.writeIdempotentResult(input.idempotencyKey, requestHash, result);
  return result;
}

export const registerCapabilitiesModule: HostControlModule = (registry, context) => {
  registry.registerUnary("GrantCapability", (request) => grantCapability(context.store, {
    sessionId: readStringField(request, "sessionId"), projectRoot: readStringField(request, "projectRoot"),
    capability: readStringField(request, "capability"), capabilityClass: readStringField(request, "capabilityClass"), idempotencyKey: readStringField(request, "idempotencyKey"),
  }));
  registry.registerUnary("RevokeCapability", (request) => revokeCapability(context.store, {
    sessionId: readStringField(request, "sessionId"), projectRoot: readStringField(request, "projectRoot"), grantId: readStringField(request, "grantId"),
  }));
  registry.registerUnary("AdmitPluginTool", (request) => admitPluginTool(context.store, {
    sessionId: readStringField(request, "sessionId"), pluginId: readStringField(request, "pluginId"), toolName: readStringField(request, "toolName"),
    argumentsJson: readStringField(request, "argumentsJson"), turnId: readStringField(request, "turnId"), runtimeGeneration: readNumberField(request, "runtimeGeneration"),
    owner: readStringField(request, "owner"), leaseToken: readStringField(request, "leaseToken"), principal: readStringField(request, "principal"),
    idempotencyKey: readStringField(request, "idempotencyKey"), toolCallId: readStringField(request, "toolCallId"),
  }));
};
