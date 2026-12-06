import type { TrustedExtensionSidecarBridge } from "../agent-sidecar";
import type {
  TrustedExtensionCommand,
  TrustedExtensionDiagnostic,
  TrustedExtensionLoadReport,
  TrustedExtensionUiRequestEnvelope,
} from "@loom/shared";
import type { AgentExtensionBridge } from "../agent-extensions";
import type { PluginRuntime } from "../plugin-runtime";
import type { RuntimeState } from "./context";

/**
 * Answers the sidecar's `extensions.*` host calls. Both turn routes install it,
 * so a plugin's commands, load diagnostics, prompts, model switches and queued
 * messages behave the same whichever host runs the turn.
 */
export function createTrustedExtensionBridge(options: {
  runtimeState: RuntimeState;
  agentExtensions: AgentExtensionBridge;
  plugins: PluginRuntime;
}): TrustedExtensionSidecarBridge {
  const { runtimeState, agentExtensions, plugins } = options;
  return {
    publishCommands: (params) =>
      agentExtensions.publishCommands(
        String(params.sessionId ?? ""),
        Array.isArray(params.commands)
          ? (params.commands as TrustedExtensionCommand[])
          : [],
      ),
    publishDiagnostics: (params) =>
      agentExtensions.publishDiagnostics(
        String(params.sessionId ?? ""),
        Array.isArray(params.diagnostics)
          ? (params.diagnostics as TrustedExtensionDiagnostic[])
          : [],
        Array.isArray(params.reports)
          ? (params.reports as TrustedExtensionLoadReport[])
          : [],
      ),
    requestUi: (params) => agentExtensions.requestUi(
        params as TrustedExtensionUiRequestEnvelope,
      ),
    configureModel: async (params) => {
      if (!runtimeState.host) throw new Error("host unavailable");
      const sessionId = String(params.sessionId ?? "").trim();
      const result = await runtimeState.host.call<{ session?: {
        providerId?: string;
        modelId?: string;
        thinkingLevel?: string;
      } | null }>("session.configure", {
        id: sessionId,
        mode: String(params.mode ?? "agent"),
        providerId: String(params.providerId ?? ""),
        modelId: String(params.modelId ?? ""),
        thinkingLevel: typeof params.thinkingLevel === "string" ? params.thinkingLevel : undefined,
      });
      if (result.session) {
        plugins.broadcastEvent("session:modelChanged", [{
          sessionId,
          modelKey: result.session.providerId && result.session.modelId
            ? `${result.session.providerId}/${result.session.modelId}`
            : null,
          thinkingLevel: result.session.thinkingLevel,
        }]);
      }
      return { ok: Boolean(result.session), session: result.session ?? null };
    },
    queuePush: async (params) => {
      if (!runtimeState.agentHostBridge) throw new Error("agent host unavailable");
      return runtimeState.agentHostBridge.queue.push({
        sessionId: String(params.sessionId ?? ""),
        content: String(params.content ?? ""),
        ...(typeof params.idempotencyKey === "string" ? { idempotencyKey: params.idempotencyKey } : {}),
      });
    },
    queuePrioritize: async (params) => {
      if (!runtimeState.agentHostBridge) throw new Error("agent host unavailable");
      await runtimeState.agentHostBridge.queue.prioritize(String(params.id ?? ""));
      return { ok: true };
    },
  };
}
