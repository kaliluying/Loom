/**
 * Host-call RPC broker: permission-gates and dispatches every call arriving
 * from an isolated plugin host process.
 */

import {
  pluginToolName,
  type PluginCompleteInput,
  type PluginProviderOAuthEvent,
  type PluginProviderOAuthPrompt,
} from "@loom/plugin-sdk";
import { BUILTIN_SPEECH_PROTOCOL_IDS } from "@loom/shared";
import {
  apiError,
  normalizePlanSafeActions,
  normalizePluginSessionInput,
  normalizePluginUsageListTurnsInput,
} from "./plugin-payloads.js";
import type {
  LoadedPlugin,
  PluginHostServices,
  RegisteredCommand,
  RegisteredPluginTool,
  RegisteredSpeechAdapter,
} from "./plugin-runtime-types.js";
import type { PluginSessionCompleteHost } from "./plugin-session-complete.js";
import type { PluginToolInvocations } from "./plugin-tool-invocations.js";
import { PluginSocketError } from "./plugin-websocket.js";

export type PluginHostDispatchContext = {
  allowlist: ReadonlySet<string>;
  commandTimeoutMs: number;
  toolTimeoutMs: number;
  getServices: () => PluginHostServices;
  getLoaded: (pluginId: string) => LoadedPlugin | undefined;
  commands: Map<string, RegisteredCommand>;
  tools: Map<string, RegisteredPluginTool>;
  speechAdapters: Map<string, RegisteredSpeechAdapter>;
  toolInvocations: PluginToolInvocations;
  sessionComplete: PluginSessionCompleteHost;
  sendToChild: (
    loaded: LoadedPlugin,
    message: Record<string, unknown>,
    timeoutMs: number,
    signal?: AbortSignal,
  ) => Promise<unknown>;
  assertPermission: (loaded: LoadedPlugin, perm: string) => void;
  assertSocketEgress: (loaded: LoadedPlugin, url: string) => void;
  registerShortcut: (
    loaded: LoadedPlugin,
    request: { id: string; accelerator: string; command: string },
  ) => {
    id: string;
    accelerator: string;
    command: string;
    registered: boolean;
    error?: string;
  };
  hostApi: (loaded: LoadedPlugin) => Record<string, Record<string, unknown> | undefined>;
};

/**
 * The broker: every plugin API call crosses here, so the permission gateway
 * and the allowlist run in the host, never in plugin-controlled code.
 */
export async function dispatchPluginHostCall(
  ctx: PluginHostDispatchContext,
  loaded: LoadedPlugin,
  api: string,
  args: unknown[],
): Promise<unknown> {
  const pluginId = loaded.manifest.id;
  const services = ctx.getServices();
  switch (api) {
    case "commands.register": {
      const descriptor = (args[0] ?? {}) as {
        id?: string;
        title?: string;
        keywords?: string[];
        category?: string;
      };
      const id = String(descriptor.id ?? "");
      if (!id) throw apiError("INVALID_ARGUMENT", "command.id is required");
      ctx.commands.set(id, {
        id,
        title: String(descriptor.title ?? id),
        category: descriptor.category,
        keywords: descriptor.keywords,
        pluginId,
        run: async () => {
          const target = ctx.getLoaded(pluginId);
          if (!target?.child) throw apiError("NOT_FOUND", `plugin not loaded: ${pluginId}`);
          await ctx.sendToChild(
            target,
            { t: "call", method: "command.run", payload: { id } },
            ctx.commandTimeoutMs,
          );
        },
      });
      return { ok: true };
    }
    case "commands.unregister": {
      ctx.commands.delete(String(args[0] ?? ""));
      return { ok: true };
    }
    case "keyboard.registerGlobalShortcut": {
      ctx.assertPermission(loaded, "keyboard.globalShortcut");
      const descriptor = (args[0] ?? {}) as {
        id?: string;
        accelerator?: string;
        command?: string;
      };
      return ctx.registerShortcut(loaded, {
        id: String(descriptor.id ?? ""),
        accelerator: String(descriptor.accelerator ?? ""),
        command: String(descriptor.command ?? ""),
      });
    }
    case "keyboard.unregisterGlobalShortcut": {
      ctx.assertPermission(loaded, "keyboard.globalShortcut");
      const registry = services.pluginShortcuts;
      if (!registry) {
        throw apiError("UNSUPPORTED", "global shortcuts are unavailable in this host");
      }
      const id = String(args[0] ?? "");
      if (!id) throw apiError("INVALID_ARGUMENT", "shortcut.id is required");
      const removed = registry.unregister(pluginId, id);
      ctx.getServices().audit?.({
        pluginId,
        api: "keyboard.globalShortcut.unregister",
        ok: removed,
        ...(removed ? {} : { errorCode: "NOT_FOUND" }),
        ts: Date.now(),
      });
      return { ok: removed };
    }
    case "keyboard.listGlobalShortcuts": {
      ctx.assertPermission(loaded, "keyboard.globalShortcut");
      const registry = services.pluginShortcuts;
      if (!registry) return [];
      return registry.list(pluginId).map((entry) => ({
        id: entry.id,
        accelerator: entry.accelerator,
        command: entry.command,
        registered: true,
      }));
    }
    case "net.websocket.connect": {
      ctx.assertPermission(loaded, "net.websocket");
      const descriptor = (args[0] ?? {}) as {
        url?: string;
        headers?: Record<string, string>;
        protocols?: string[];
        timeoutMs?: number;
      };
      const url = String(descriptor.url ?? "");
      const registry = services.pluginSockets;
      if (!registry) {
        throw apiError("UNSUPPORTED", "real-time connections are unavailable in this host");
      }
      // Same allowlist, same chokepoint: a socket to an undeclared host is
      // refused before the transport is asked to open anything.
      ctx.assertSocketEgress(loaded, url);
      try {
        const result = await registry.connect({
          pluginId,
          url,
          headers: descriptor.headers,
          protocols: descriptor.protocols,
          timeoutMs:
            typeof descriptor.timeoutMs === "number" ? descriptor.timeoutMs : undefined,
        });
        ctx.getServices().audit?.({
          pluginId,
          api: "net.websocket.connect",
          ok: true,
          ts: Date.now(),
          url,
          socketId: result.socketId,
        });
        return result;
      } catch (error) {
        const code =
          error instanceof PluginSocketError ? error.code : "CONNECT_FAILED";
        ctx.getServices().audit?.({
          pluginId,
          api: "net.websocket.connect",
          ok: false,
          errorCode: code,
          ts: Date.now(),
          url,
        });
        throw apiError(code, (error as Error).message);
      }
    }
    case "net.websocket.send": {
      ctx.assertPermission(loaded, "net.websocket");
      const registry = services.pluginSockets;
      if (!registry) {
        throw apiError("UNSUPPORTED", "real-time connections are unavailable in this host");
      }
      const descriptor = (args[0] ?? {}) as {
        socketId?: string;
        data?: string | Uint8Array;
      };
      try {
        registry.send({
          pluginId,
          socketId: String(descriptor.socketId ?? ""),
          data: descriptor.data ?? "",
        });
        return { ok: true };
      } catch (error) {
        // Sends are frequent enough that auditing every one would drown the
        // log; only refusals are recorded, and they name no payload.
        if (error instanceof PluginSocketError) {
          ctx.getServices().audit?.({
            pluginId,
            api: "net.websocket.send",
            ok: false,
            errorCode: error.code,
            ts: Date.now(),
          });
          throw apiError(error.code, error.message);
        }
        throw error;
      }
    }
    case "net.websocket.close": {
      ctx.assertPermission(loaded, "net.websocket");
      const registry = services.pluginSockets;
      if (!registry) {
        throw apiError("UNSUPPORTED", "real-time connections are unavailable in this host");
      }
      const descriptor = (args[0] ?? {}) as {
        socketId?: string;
        code?: number;
        reason?: string;
      };
      try {
        registry.close({
          pluginId,
          socketId: String(descriptor.socketId ?? ""),
          code: typeof descriptor.code === "number" ? descriptor.code : undefined,
          reason: typeof descriptor.reason === "string" ? descriptor.reason : undefined,
        });
        ctx.getServices().audit?.({
          pluginId,
          api: "net.websocket.close",
          ok: true,
          ts: Date.now(),
          socketId: descriptor.socketId,
        });
        return { ok: true };
      } catch (error) {
        const code = error instanceof PluginSocketError ? error.code : "NOT_FOUND";
        ctx.getServices().audit?.({
          pluginId,
          api: "net.websocket.close",
          ok: false,
          errorCode: code,
          ts: Date.now(),
        });
        throw apiError(code, (error as Error).message);
      }
    }
    case "agent.registerTool": {
      ctx.assertPermission(loaded, "agent.tool.register");
      const descriptor = (args[0] ?? {}) as {
        name?: string;
        description?: string;
        risk?: string;
        schema?: unknown;
        outputSchema?: unknown;
        planSafeActions?: unknown;
      };
      const name = String(descriptor.name ?? "");
      if (!name) throw apiError("INVALID_ARGUMENT", "tool.name is required");
      const fullName = pluginToolName(pluginId, name);
      const planSafeActions = normalizePlanSafeActions(
        descriptor.planSafeActions,
        descriptor.schema,
        name,
      );
      const outputSchema =
        typeof descriptor.outputSchema === "object" &&
        descriptor.outputSchema !== null &&
        !Array.isArray(descriptor.outputSchema)
          ? descriptor.outputSchema
          : undefined;
      ctx.tools.set(fullName, {
        fullName,
        pluginId,
        name,
        description: String(descriptor.description ?? ""),
        risk: descriptor.risk,
        schema: descriptor.schema,
        ...(outputSchema !== undefined ? { outputSchema } : {}),
        planSafeActions,
        execute: async (toolArgs, toolCtx) => {
          // Plan/Goal mode only allows declared plan-safe actions. The
          // runtime normally hides unsafe tools from the model, but the
          // host must still reject a stray call (ADR 0211).
          if (toolCtx?.mode === "plan" || toolCtx?.mode === "goal") {
            const allowed = planSafeActions;
            if (allowed.length === 0) {
              throw apiError(
                "PERMISSION_DENIED",
                `plugin tool ${name} is not available in ${toolCtx.mode} mode`,
              );
            }
            const action =
              toolArgs && typeof toolArgs === "object" && !Array.isArray(toolArgs)
                ? (toolArgs as { action?: unknown }).action
                : undefined;
            if (typeof action !== "string" || !allowed.includes(action)) {
              throw apiError(
                "PERMISSION_DENIED",
                `plugin tool ${name} action ${JSON.stringify(action)} is not allowed in ${toolCtx.mode} mode`,
              );
            }
          }
          const target = ctx.getLoaded(pluginId);
          if (!target?.child || target !== loaded || target.disposing) {
            throw apiError("NOT_FOUND", `plugin not loaded: ${pluginId}`);
          }
          const sessionId = String(toolCtx?.sessionId ?? "");
          const invocation = ctx.toolInvocations.begin(target, {
            pluginId,
            sessionId,
            toolName: name,
            turnId: toolCtx?.turnId,
            signal: toolCtx?.signal,
          });
          try {
            return await ctx.sendToChild(
              target,
              {
                t: "call",
                method: "tool.execute",
                invocationId: invocation.id,
                payload: {
                  name,
                  args: toolArgs,
                  sessionId,
                  turnId: toolCtx?.turnId,
                  mode: toolCtx?.mode,
                  modelKey: toolCtx?.modelKey,
                  thinkingLevel: toolCtx?.thinkingLevel,
                },
              },
              ctx.toolTimeoutMs,
              invocation.signal,
            );
          } catch (error) {
            ctx.toolInvocations.cancel(invocation, error);
            throw error;
          } finally {
            ctx.toolInvocations.finish(invocation);
          }
        },
      });
      return { ok: true };
    }
    case "agent.unregisterTool": {
      ctx.tools.delete(pluginToolName(pluginId, String(args[0] ?? "")));
      return { ok: true };
    }
    case "speech.registerAdapter": {
      ctx.assertPermission(loaded, "speech.adapter.register");
      const descriptor = (args[0] ?? {}) as {
        protocol?: string;
        label?: string;
        roles?: unknown;
      };
      const protocol = String(descriptor.protocol ?? "").trim();
      if (!/^[a-z][a-z0-9._-]{0,63}$/.test(protocol)) {
        throw apiError("INVALID_ARGUMENT", "speech protocol is invalid");
      }
      if ((BUILTIN_SPEECH_PROTOCOL_IDS as readonly string[]).includes(protocol)) {
        throw apiError("CONFLICT", "speech protocol is reserved");
      }
      const existing = ctx.speechAdapters.get(protocol);
      if (existing && existing.pluginId !== pluginId) {
        throw apiError("CONFLICT", `speech protocol in use: ${protocol}`);
      }
      const roles = Array.isArray(descriptor.roles)
        ? descriptor.roles.filter((role): role is "transcribe" | "synthesize" =>
            role === "transcribe" || role === "synthesize",
          )
        : [];
      if (roles.length === 0) throw apiError("INVALID_ARGUMENT", "speech roles are required");
      ctx.speechAdapters.set(protocol, {
        protocol,
        label: String(descriptor.label ?? protocol),
        roles: [...new Set(roles)],
        pluginId,
      });
      ctx.getServices().audit?.({
        pluginId,
        api: "speech.registerAdapter",
        ok: true,
        ts: Date.now(),
        protocol,
      });
      return { ok: true };
    }
    case "speech.unregisterAdapter": {
      const protocol = String(args[0] ?? "").trim();
      const existing = ctx.speechAdapters.get(protocol);
      if (existing?.pluginId === pluginId) ctx.speechAdapters.delete(protocol);
      return { ok: true };
    }
    case "models.list": {
      ctx.assertPermission(loaded, "models.list");
      const models = (await ctx.getServices().listModels?.()) ?? [];
      ctx.getServices().audit?.({
        pluginId,
        api: "models.list",
        ok: true,
        count: models.length,
        ts: Date.now(),
      });
      return models;
    }
    case "session.getLlmContext": {
      return ctx.sessionComplete.readSessionContext(loaded);
    }
    case "session.getActive": {
      // The selected session, not a session the plugin names: the host
      // reports what the user is looking at and refuses to address anything
      // else (spec 07-plugins/03 §session).
      return ctx.sessionComplete.readActiveSession(loaded);
    }
    case "session.getAutoTitleContext": {
      ctx.assertPermission(loaded, "session.autoTitle");
      const input = normalizePluginSessionInput(args[0] ?? {}, "other");
      const sessionId = typeof input.sessionId === "string" ? input.sessionId.trim() : "";
      if (!sessionId || sessionId.length > 128) {
        throw apiError("INVALID_PARAMS", "sessionId must be a non-empty string");
      }
      if (!services.session?.getAutoTitleContext) {
        throw apiError("UNSUPPORTED", "host api not available: session.getAutoTitleContext");
      }
      const context = await services.session.getAutoTitleContext(
        loaded.manifest.id,
        { sessionId },
      );
      ctx.getServices().audit?.({
        pluginId,
        api,
        ok: true,
        sessionId,
        ts: Date.now(),
      });
      return context;
    }
    case "session.setAutoTitle": {
      ctx.assertPermission(loaded, "session.autoTitle");
      const input = normalizePluginSessionInput(args[0] ?? {}, "other");
      const sessionId = typeof input.sessionId === "string" ? input.sessionId.trim() : "";
      const expectedTitle = typeof input.expectedTitle === "string" ? input.expectedTitle : "";
      const title = typeof input.title === "string" ? input.title : "";
      if (!sessionId || sessionId.length > 128 || !expectedTitle || !title) {
        throw apiError("INVALID_PARAMS", "sessionId, expectedTitle and title are required");
      }
      if ([...expectedTitle].length > 80 || [...title].length > 80) {
        throw apiError("LIMIT_EXCEEDED", "session title exceeds 80 characters");
      }
      if (!services.session?.setAutoTitle) {
        throw apiError("UNSUPPORTED", "host api not available: session.setAutoTitle");
      }
      const result = await services.session.setAutoTitle(loaded.manifest.id, {
        sessionId,
        expectedTitle,
        title,
      }) as { updated?: unknown };
      ctx.getServices().audit?.({
        pluginId,
        api,
        ok: true,
        sessionId,
        updated: result?.updated === true,
        ts: Date.now(),
      });
      return result;
    }
    case "session.import": {
      ctx.assertPermission(loaded, "session.import");
      const input = normalizePluginSessionInput(args[0] ?? {}, "import");
      if (input.projectId !== undefined && input.projectId !== null) {
        ctx.assertPermission(loaded, "project.create");
      }
      const source = ctx.sessionComplete.sessionSource(loaded, input.source);
      input.sourceLabel = source.label;
      if (!services.session?.import) {
        throw apiError("UNSUPPORTED", "host api not available: session.import");
      }
      return services.session.import(loaded.manifest.id, input);
    }
    case "session.importBatch": {
      ctx.assertPermission(loaded, "session.import");
      const input = normalizePluginSessionInput(args[0] ?? {}, "batch");
      const items = Array.isArray(input.sessions) ? input.sessions : [];
      if (items.some((item: unknown) => item && typeof item === "object" &&
        (item as Record<string, unknown>).projectId !== undefined &&
        (item as Record<string, unknown>).projectId !== null)) {
        ctx.assertPermission(loaded, "project.create");
      }
      const source = ctx.sessionComplete.sessionSource(loaded, input.source);
      input.sourceLabel = source.label;
      if (!services.session?.importBatch) {
        throw apiError("UNSUPPORTED", "host api not available: session.importBatch");
      }
      return services.session.importBatch(loaded.manifest.id, input);
    }
    case "project.create": {
      ctx.assertPermission(loaded, "project.create");
      const input = args[0];
      if (!input || typeof input !== "object" || Array.isArray(input)) {
        throw apiError("INVALID_PARAMS", "project input must be an object");
      }
      const path = (input as Record<string, unknown>).path;
      if (typeof path !== "string" || !path.trim() || [...path].length > 4096) {
        throw apiError("INVALID_PARAMS", "project path must be a non-empty string");
      }
      if (!services.project?.create) {
        throw apiError("UNSUPPORTED", "host api not available: project.create");
      }
      return services.project.create(loaded.manifest.id, { path: path.trim() });
    }
    case "providers.oauth.prompt": {
      ctx.assertPermission(loaded, "provider.oauth");
      ctx.sessionComplete.assertHasOAuthProvider(loaded);
      const loginId = args[0];
      const input = args[1];
      if (typeof loginId !== "string" || !loginId || !input || typeof input !== "object") {
        throw apiError("INVALID_ARGUMENT", "provider OAuth prompt requires a loginId and request");
      }
      if (!services.providerOAuthPrompt) {
        throw apiError("UNSUPPORTED", "provider OAuth prompts are unavailable in this host");
      }
      ctx.getServices().audit?.({ pluginId, api, ok: true, ts: Date.now(), kind: "prompt" });
      return services.providerOAuthPrompt(pluginId, loginId, input as PluginProviderOAuthPrompt);
    }
    case "providers.oauth.notify": {
      ctx.assertPermission(loaded, "provider.oauth");
      ctx.sessionComplete.assertHasOAuthProvider(loaded);
      const loginId = args[0];
      const event = args[1];
      if (typeof loginId !== "string" || !loginId || !event || typeof event !== "object") {
        throw apiError("INVALID_ARGUMENT", "provider OAuth notification requires a loginId and event");
      }
      if (!services.providerOAuthNotify) {
        throw apiError("UNSUPPORTED", "provider OAuth notifications are unavailable in this host");
      }
      const kind = (event as { kind?: unknown }).kind;
      if (!new Set(["info", "authUrl", "deviceCode", "progress"]).has(String(kind))) {
        throw apiError("INVALID_ARGUMENT", "unsupported provider OAuth event");
      }
      ctx.getServices().audit?.({ pluginId, api, ok: true, ts: Date.now(), kind });
      return services.providerOAuthNotify(pluginId, loginId, event as PluginProviderOAuthEvent);
    }
    case "session.list": {
      ctx.assertPermission(loaded, "session.read.own");
      const input = normalizePluginSessionInput(args[0] ?? {}, "other");
      if (input.source !== undefined) ctx.sessionComplete.sessionSource(loaded, input.source);
      if (!services.session?.list) {
        throw apiError("UNSUPPORTED", "host api not available: session.list");
      }
      return services.session.list(loaded.manifest.id, input);
    }
    case "session.get": {
      ctx.assertPermission(loaded, "session.read.own");
      const input = normalizePluginSessionInput(args[0] ?? {}, "other");
      if (!services.session?.get) {
        throw apiError("UNSUPPORTED", "host api not available: session.get");
      }
      return services.session.get(loaded.manifest.id, input);
    }
    case "session.listMessages": {
      ctx.assertPermission(loaded, "session.read.own");
      const input = normalizePluginSessionInput(args[0] ?? {}, "other");
      if (!services.session?.listMessages) {
        throw apiError("UNSUPPORTED", "host api not available: session.listMessages");
      }
      return services.session.listMessages(loaded.manifest.id, input);
    }
    case "session.rename": {
      ctx.assertPermission(loaded, "session.update.own");
      const input = normalizePluginSessionInput(args[0] ?? {}, "other");
      if (!services.session?.rename) {
        throw apiError("UNSUPPORTED", "host api not available: session.rename");
      }
      return services.session.rename(loaded.manifest.id, input);
    }
    case "session.delete": {
      ctx.assertPermission(loaded, "session.delete.own");
      const input = normalizePluginSessionInput(args[0] ?? {}, "other");
      if (!services.session?.delete) {
        throw apiError("UNSUPPORTED", "host api not available: session.delete");
      }
      return services.session.delete(loaded.manifest.id, input);
    }
    case "usage.listTurns": {
      // Read-only completed-turn facts (spec 07-plugins/03 §usage): flat
      // counters and identifiers, no message body, no write path. Every
      // dashboard shape stays the plugin's own computation.
      ctx.assertPermission(loaded, "usage.read");
      const input = normalizePluginUsageListTurnsInput(args[0]);
      if (!services.usage?.listTurns) {
        throw apiError("UNSUPPORTED", "host api not available: usage.listTurns");
      }
      return services.usage.listTurns(loaded.manifest.id, input);
    }
    case "migration.requestExternalScanConsent": {
      ctx.assertPermission(loaded, "config.import");
      if (!services.migration?.requestExternalScanConsent) {
        throw apiError("UNSUPPORTED", "host api not available: migration.requestExternalScanConsent");
      }
      const result = await services.migration.requestExternalScanConsent(
        loaded.manifest.id,
        loaded.manifest.name,
        args[0] ?? {},
      );
      ctx.getServices().audit?.({
        pluginId,
        api,
        ok: true,
        granted: result.granted,
        ts: Date.now(),
      });
      return result;
    }
    case "migration.importProviders": {
      ctx.assertPermission(loaded, "config.import");
      if (!services.migration?.importProviders) {
        throw apiError("UNSUPPORTED", "host api not available: migration.importProviders");
      }
      const outcome = await services.migration.importProviders(
        loaded.manifest.id,
        args[0] ?? {},
      );
      ctx.getServices().audit?.({ pluginId, api, ok: true, ts: Date.now() });
      return outcome;
    }
    case "migration.importMcpServers": {
      ctx.assertPermission(loaded, "config.import");
      if (!services.migration?.importMcpServers) {
        throw apiError("UNSUPPORTED", "host api not available: migration.importMcpServers");
      }
      const outcome = await services.migration.importMcpServers(
        loaded.manifest.id,
        args[0] ?? {},
      );
      ctx.getServices().audit?.({ pluginId, api, ok: true, ts: Date.now() });
      return outcome;
    }
    case "migration.importSkills": {
      ctx.assertPermission(loaded, "config.import");
      if (!services.migration?.importSkills) {
        throw apiError("UNSUPPORTED", "host api not available: migration.importSkills");
      }
      const outcome = await services.migration.importSkills(
        loaded.manifest.id,
        args[0] ?? {},
      );
      ctx.getServices().audit?.({ pluginId, api, ok: true, ts: Date.now() });
      return outcome;
    }
    case "agent.complete": {
      return ctx.sessionComplete.runAgentComplete(loaded, (args[0] ?? {}) as PluginCompleteInput);
    }
    default: {
      if (!ctx.allowlist.has(api)) {
        ctx.getServices().audit?.({
          pluginId,
          api,
          ok: false,
          errorCode: "UNSUPPORTED",
          ts: Date.now(),
        });
        throw apiError("UNSUPPORTED", `host api not available: ${api}`);
      }
      const [group, member] = api.split(".");
      const groups = ctx.hostApi(loaded);
      const target = groups[group]?.[member];
      if (typeof target !== "function") {
        throw apiError("UNSUPPORTED", `host api not available: ${api}`);
      }
      return target(...args);
    }
  }
}
