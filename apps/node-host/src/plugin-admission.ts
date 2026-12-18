import { FailedPreconditionError, InvalidArgumentError, PermissionDeniedError } from "./errors.js";
import { isPlainRecord, readNumberField, readStringField } from "./rpc-fields.js";
import type { HostControlModule } from "./rpc-registry.js";
import { ensureActiveSession, readSessionRow } from "./sessions.js";
import { readString, type NodeHostStore } from "./store.js";
import { verifyTurnLeaseLocked } from "./turn-leases.js";

export type ProtoPluginToolAdmission = {
  admitted: boolean;
  sessionId: string;
  pluginId: string;
  toolName: string;
  requiredCapability: string;
  pluginPrincipal: string;
  admissionId: string;
  eventRevision: number;
  errorCode: string;
};

function isPluginAdmission(value: unknown): value is ProtoPluginToolAdmission {
  return isPlainRecord(value)
    && typeof value.admitted === "boolean"
    && typeof value.sessionId === "string"
    && typeof value.pluginId === "string"
    && typeof value.toolName === "string"
    && typeof value.requiredCapability === "string"
    && typeof value.pluginPrincipal === "string"
    && typeof value.admissionId === "string"
    && typeof value.eventRevision === "number"
    && typeof value.errorCode === "string";
}

export function admitPluginTool(
  store: NodeHostStore,
  input: {
    sessionId: string; pluginId: string; toolName: string; argumentsJson: string; turnId: string;
    runtimeGeneration: number; owner: string; leaseToken: string; principal: string;
    idempotencyKey: string; toolCallId: string;
  },
): ProtoPluginToolAdmission {
  const pluginId = input.pluginId.trim();
  const toolName = input.toolName.trim();
  if (!pluginId || !toolName) throw new InvalidArgumentError("plugin_id and tool_name must be non-empty");
  if (!input.idempotencyKey || input.idempotencyKey.length > 256 || !input.toolCallId || input.toolCallId.length > 256) {
    throw new InvalidArgumentError("tool call and idempotency keys must contain 1 to 256 characters");
  }
  const expectedPrincipal = input.turnId ? "agent-runtime" : "electron-main";
  if (input.principal && input.principal !== expectedPrincipal) throw new PermissionDeniedError("invalid tool principal");
  const requestHash = store.commandRequestHash(input.idempotencyKey, {
    operation: "AdmitPluginTool", sessionId: input.sessionId, pluginId, toolName,
    argumentsJson: input.argumentsJson, turnId: input.turnId, runtimeGeneration: input.runtimeGeneration,
    owner: input.owner, leaseToken: input.leaseToken, toolCallId: input.toolCallId,
  });
  const aliases = [
    ["plugin.call", "plugin.call"], ["plugin", "plugin.call"], ["plugin", "plugin"],
    ["plugin.call", "tools.plugin"], ["plugin." + pluginId, "plugin.call"],
    ["plugin." + pluginId, "plugin." + pluginId],
  ];
  const outcome = store.withImmediateTransaction<ProtoPluginToolAdmission | { error: Error }>(() => {
    ensureActiveSession(store, input.sessionId);
    if (input.turnId) {
      const lease = verifyTurnLeaseLocked(store, {
        sessionId: input.sessionId, turnId: input.turnId, runtimeGeneration: input.runtimeGeneration,
        owner: input.owner, leaseToken: input.leaseToken, forbidTaskTurn: true,
      });
      if (!lease.ok) return { error: lease.error };
    }
    const session = readSessionRow(store, input.sessionId);
    const projectRoot = readString(session, "project_root");
    const granted = aliases.some(([capability, capabilityClass]) =>
      store.queryOne(
        "SELECT 1 FROM capability_grants WHERE session_id = ? AND project_root = ? AND capability = ? AND capability_class = ? AND revoked = 0 LIMIT 1",
        input.sessionId, projectRoot, capability, capabilityClass,
      ) !== null,
    );
    const pluginPrincipal = "plugin:" + pluginId;
    if (!granted) {
      store.appendEvent("audit.plugin.denied", input.sessionId, {
        projectRoot, principal: expectedPrincipal, capability: "plugin.call", pluginId, pluginPrincipal,
        toolName, toolCallId: input.toolCallId, reason: "capability plugin.call not granted",
      });
      return { error: new PermissionDeniedError("capability plugin.call not granted") };
    }
    const previous = store.readIdempotentResult(input.idempotencyKey, requestHash, input.sessionId);
    if (previous) {
      if (!isPluginAdmission(previous)) throw new FailedPreconditionError("stored plugin admission is invalid");
      return previous;
    }
    const admissionId = store.generateId("adm_plugin");
    const eventRevision = store.appendEvent("audit.plugin.call", input.sessionId, {
      projectRoot, principal: expectedPrincipal, capability: "plugin.call", pluginId, pluginPrincipal,
      toolName, toolCallId: input.toolCallId, admissionId,
    });
    const result: ProtoPluginToolAdmission = {
      admitted: true, sessionId: input.sessionId, pluginId, toolName, requiredCapability: "plugin.call",
      pluginPrincipal, admissionId, eventRevision, errorCode: "",
    };
    store.writeIdempotentResult(input.idempotencyKey, requestHash, result, input.sessionId);
    return result;
  });
  if ("error" in outcome) throw outcome.error;
  return outcome;
}

export const registerPluginAdmissionModule: HostControlModule = (registry, context) => {
  registry.registerUnary("AdmitPluginTool", (request) =>
    admitPluginTool(context.store, {
      sessionId: readStringField(request, "sessionId"), pluginId: readStringField(request, "pluginId"),
      toolName: readStringField(request, "toolName"), argumentsJson: readStringField(request, "argumentsJson"),
      turnId: readStringField(request, "turnId"), runtimeGeneration: readNumberField(request, "runtimeGeneration"),
      owner: readStringField(request, "owner"), leaseToken: readStringField(request, "leaseToken"),
      principal: readStringField(request, "principal"), idempotencyKey: readStringField(request, "idempotencyKey"),
      toolCallId: readStringField(request, "toolCallId"),
    }),
  );
};
