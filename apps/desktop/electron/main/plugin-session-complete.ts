/**
 * Session context/source access, OAuth provider declaration checks, and
 * rate-limited side completions (`agent.complete`) for plugin host calls.
 */

import {
  pluginToolName,
  resolvePluginLocalizedString,
  type PluginActiveSession,
  type PluginCompleteInput,
  type PluginCompleteResult,
  type PluginLlmContext,
  type PluginProviderContrib,
} from "@loom/plugin-sdk";
import { rateWindowExceeded } from "./plugin-host-notes.js";
import { apiError } from "./plugin-payloads.js";
import type { LoadedPlugin, PluginHostServices } from "./plugin-runtime-types.js";
import type { PluginToolInvocation } from "./plugin-tool-invocations.js";

const COMPLETE_RATE_WINDOW_MS = 60_000;

export type PluginSessionCompleteLimits = {
  completeTimeoutMs: number;
  maxCompletesPerWindow: number;
  maxSystemChars: number;
  maxMessageChars: number;
};

export type PluginSessionCompleteContext = {
  getServices: () => PluginHostServices;
  inFlightTool: (pluginId: string) => PluginToolInvocation | undefined;
  assertPermission: (loaded: LoadedPlugin, perm: string) => void;
  limits: PluginSessionCompleteLimits;
};

export class PluginSessionCompleteHost {
  private completeRate = new Map<string, { windowStart: number; count: number }>();
  private readonly ctx: PluginSessionCompleteContext;

  constructor(ctx: PluginSessionCompleteContext) {
    this.ctx = ctx;
  }

  private get services(): PluginHostServices {
    return this.ctx.getServices();
  }

  private completeRateExceeded(pluginId: string): boolean {
    return rateWindowExceeded(
      this.completeRate,
      pluginId,
      Date.now(),
      COMPLETE_RATE_WINDOW_MS,
      this.ctx.limits.maxCompletesPerWindow,
    );
  }

  /**
   * `session.getActive`: the selected session as the shell shows it.
   *
   * Ungated like `workspace.get`, because it reports facts the user already
   * sees — the session on screen and its project path — and never a session the
   * plugin names. Turn identity comes from the host's live turn map, so a plugin
   * does not have to infer a running task from the previous turn's end event.
   */
  async readActiveSession(loaded: LoadedPlugin): Promise<PluginActiveSession | null> {
    if (!this.services.getActiveSession) {
      throw apiError("UNSUPPORTED", "host api not available: session.getActive");
    }
    // A project-scoped plugin is not part of another project's conversation, so
    // it does not get to read which session that project has open.
    if (!this.services.isPluginActiveInProject?.(loaded.manifest.id)) {
      throw apiError("PERMISSION_DENIED", "plugin is not active in this project");
    }
    const snapshot = this.services.getActiveSession();
    this.services.audit?.({
      pluginId: loaded.manifest.id,
      api: "session.getActive",
      ok: true,
      ts: Date.now(),
    });
    return snapshot;
  }

  async readSessionContext(loaded: LoadedPlugin): Promise<PluginLlmContext> {
    this.ctx.assertPermission(loaded, "session.read");
    const inFlight = this.ctx.inFlightTool(loaded.manifest.id);
    const sessionId = inFlight?.sessionId?.trim() ?? "";
    if (!sessionId) {
      throw apiError("INVALID_ARGUMENT", "session context is only available during tool execution");
    }
    if (!this.services.getSessionContext) {
      throw apiError("UNSUPPORTED", "host api not available: session.getLlmContext");
    }
    const stripToolName = inFlight?.toolName
      ? pluginToolName(loaded.manifest.id, inFlight.toolName)
      : undefined;
    const context = await this.services.getSessionContext(sessionId, stripToolName);
    this.services.audit?.({
      pluginId: loaded.manifest.id,
      api: "session.getLlmContext",
      ok: true,
      sessionId,
      count: context.messages.length,
      truncated: context.truncated,
      ts: Date.now(),
    });
    return context;
  }

  async runAgentComplete(
    loaded: LoadedPlugin,
    input: PluginCompleteInput,
  ): Promise<PluginCompleteResult> {
    this.ctx.assertPermission(loaded, "agent.complete");
    const modelKey = String(input.modelKey ?? "").trim();
    if (!modelKey || !modelKey.includes("/")) {
      throw apiError("INVALID_ARGUMENT", "modelKey must be providerId/modelId");
    }
    const system = typeof input.system === "string" ? input.system : "";
    if (system.length > this.ctx.limits.maxSystemChars) {
      throw apiError("INVALID_ARGUMENT", "system prompt exceeds 32 KiB");
    }
    const messages = Array.isArray(input.messages) ? input.messages : [];
    const messageChars = messages.reduce(
      (sum, message) => sum + String(message?.content ?? "").length,
      0,
    );
    if (messageChars > this.ctx.limits.maxMessageChars) {
      throw apiError("INVALID_ARGUMENT", "messages exceed 200k characters");
    }
    if (this.completeRateExceeded(loaded.manifest.id)) {
      this.services.audit?.({
        pluginId: loaded.manifest.id,
        api: "agent.complete",
        ok: false,
        errorCode: "RATE_LIMITED",
        ts: Date.now(),
      });
      throw apiError("RATE_LIMITED", "plugin completion rate exceeded");
    }
    const includeSessionContext = input.includeSessionContext === true;
    if (includeSessionContext) {
      this.ctx.assertPermission(loaded, "session.read");
    }
    const inFlight = this.ctx.inFlightTool(loaded.manifest.id);
    if (includeSessionContext && !inFlight?.sessionId) {
      throw apiError("INVALID_ARGUMENT", "session context is only available during tool execution");
    }
    if (!this.services.complete) {
      throw apiError("UNSUPPORTED", "host api not available: agent.complete");
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.ctx.limits.completeTimeoutMs);
    let result: PluginCompleteResult;
    try {
      result = await this.services.complete({
        modelKey,
        thinkingLevel: input.thinkingLevel,
        system: system || undefined,
        messages,
        includeSessionContext,
        sessionId: inFlight?.sessionId,
        stripToolName: inFlight?.toolName
          ? pluginToolName(loaded.manifest.id, inFlight.toolName)
          : undefined,
        signal: controller.signal,
      });
    } catch (error) {
      if (controller.signal.aborted) {
        this.services.audit?.({
          pluginId: loaded.manifest.id,
          api: "agent.complete",
          ok: false,
          errorCode: "TIMEOUT",
          ts: Date.now(),
        });
        throw apiError("TIMEOUT", "plugin completion timed out");
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
    this.services.audit?.({
      pluginId: loaded.manifest.id,
      api: "agent.complete",
      ok: true,
      modelKey: result.modelKey,
      systemChars: system.length,
      messageChars,
      outputChars: result.text.length,
      usage: result.usage,
      ts: Date.now(),
    });
    return result;
  }

  assertHasOAuthProvider(loaded: LoadedPlugin): void {
    const providers = (loaded.manifest.contributes?.providers ?? []) as PluginProviderContrib[];
    if (!providers.some((provider) => provider.authKind === "oauth")) {
      throw apiError("PERMISSION_DENIED", "provider OAuth requires a declared OAuth provider");
    }
  }

  sessionSource(
    loaded: LoadedPlugin,
    rawSource: unknown,
  ): { id: string; label?: string } {
    const source = typeof rawSource === "string" ? rawSource.trim() : "";
    const entry = (loaded.manifest.contributes?.sessionSources ?? []).find(
      (candidate) => candidate.id === source,
    );
    if (!entry) {
      throw apiError("PERMISSION_DENIED", "session source is not declared by the manifest");
    }
    return {
      id: entry.id,
      label: resolvePluginLocalizedString(entry.label, this.services.getLocale?.(), entry.id),
    };
  }
}
