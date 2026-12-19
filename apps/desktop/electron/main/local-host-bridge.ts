import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import { APP_VERSION, CATALOG_DEFAULT_CONTEXT_WINDOW, isRecord } from "@loom/shared";
import type { HostNotificationHandler, ProcessExitHandler } from "./host-process.ts";
import type { LocalHostProcess } from "./local-host-process.ts";
import type {
  HostProviderRecord,
  HostTurnAdmission,
  LocalHostClient,
} from "./local-host-client.ts";
import { type HostSession, readHostSessionConfiguration } from "./local-host-client.ts";

export type { HostNotificationHandler, ProcessExitHandler };

const DEFAULT_SETTINGS: Record<string, unknown> = {
  defaultMode: "agent",
  defaultCommandShell: "bash",
  theme: "dark",
  enterToSend: true,
  largePasteThreshold: 10_000,
  contextCompaction: {
    enabled: true,
    reserveTokens: 16384,
  },
};

type ProviderWarning = (message: string, providerId: string) => void;

type CompatibilityTurnLease = {
  admission: HostTurnAdmission;
  timer?: ReturnType<typeof setTimeout>;
  renewal?: Promise<void>;
};

function toRuntimeProvider(p: HostProviderRecord, warn?: ProviderWarning) {
  let parsed: unknown = [];
  try {
    if (p.modelsJson) parsed = JSON.parse(p.modelsJson);
  } catch {
    warn?.("provider modelsJson is not valid JSON", p.id);
  }
  const models = Array.isArray(parsed)
    ? parsed.filter(isRecord).flatMap((m) => {
        if (typeof m.id !== "string" || m.id.trim() === "") return [];
        return [{
          ...m,
          id: m.id.trim(),
          contextWindow:
            typeof m.contextWindow === "number" ? m.contextWindow : CATALOG_DEFAULT_CONTEXT_WINDOW,
          maxTokens:
            typeof m.maxTokens === "number"
              ? m.maxTokens
              : typeof m.maxOutputTokens === "number"
                ? m.maxOutputTokens
                : 4_096,
          thinkingLevels: Array.isArray(m.thinkingLevels) ? m.thinkingLevels : [],
          defaultThinkingLevel: m.defaultThinkingLevel ?? null,
        }];
      })
    : [];
  let config: Record<string, unknown> = {};
  try {
    if (p.configJson) config = JSON.parse(p.configJson);
  } catch {
    warn?.("provider configJson is not valid JSON", p.id);
  }
  return {
    id: p.id,
    name: p.name,
    vendorKey: p.vendorKey || undefined,
    baseUrl: p.baseUrl || undefined,
    apiStyle: p.apiStyle || undefined,
    authKind: p.authKind || undefined,
    hasSecret: Boolean(p.hasSecret),
    defaultModelId: p.defaultModelId || undefined,
    models,
    enabled: p.enabled !== false,
    ownerPluginId: p.ownerPluginId || undefined,
    hasOauth: p.hasOauth === true,
    headers: config.headers as Record<string, string> | undefined,
    supportsVision: config.supportsVision as boolean | undefined,
  };
}

function worktreeOf(session: { worktreeJson?: string }): unknown {
  if (!session.worktreeJson) return undefined;
  try {
    return JSON.parse(session.worktreeJson);
  } catch {
    return undefined;
  }
}

function toRuntimeSession(session: HostSession, meta = readHostSessionConfiguration(session)) {
  return {
    id: session.id,
    title: session.title,
    projectPath: session.projectRoot,
    createdAt: new Date(session.createdAtMs).toISOString(),
    updatedAt: new Date(session.updatedAtMs).toISOString(),
    mode: meta.mode ?? session.mode ?? "agent",
    messageCount: session.messageCount,
    scheduledRun: Boolean(session.scheduledRun),
    ...(worktreeOf(session) ? { worktree: worktreeOf(session) } : {}),
    ...(session.messagesJson ? { messages: session.messagesJson.map((j) => JSON.parse(j)) } : {}),
    ...(Object.hasOwn(meta, "providerId") ? { providerId: meta.providerId ?? null } : {}),
    ...(Object.hasOwn(meta, "modelId") ? { modelId: meta.modelId ?? null } : {}),
    ...(Object.hasOwn(meta, "thinkingLevel") ? { thinkingLevel: meta.thinkingLevel ?? "off" } : {}),
    permissionMode: meta.permissionMode ?? session.permissionMode ?? "inherit",
    ...(Object.hasOwn(meta, "fastMode") ? { fastMode: Boolean(meta.fastMode) } : {}),
    ...(typeof meta.createdBySessionId === "string" && meta.createdBySessionId
      ? { createdBySessionId: meta.createdBySessionId }
      : {}),
  };
}

export class LocalHostBridge {
  readonly generation = randomUUID();
  readonly binaryPath = "node-host";
  private readonly dataDir: string;
  private readonly client: LocalHostClient;
  private readonly localHostProcess: LocalHostProcess;
  private readonly compatibilityTurnLeases = new Map<string, CompatibilityTurnLease>();
  private readonly removeProcessExitHandler: () => void;
  private notificationStream: ReturnType<LocalHostClient["subscribeNotifications"]> | null = null;
  private readonly notificationHandlers = new Set<HostNotificationHandler>();

  private readonly warn?: ProviderWarning;

  constructor(
    dataDir: string,
    client: LocalHostClient,
    localHostProcess: LocalHostProcess,
    warn?: ProviderWarning,
  ) {
    this.dataDir = dataDir;
    this.client = client;
    this.localHostProcess = localHostProcess;
    this.warn = warn;
    this.removeProcessExitHandler = localHostProcess.onExit(() => this.clearCompatibilityTurnLeases());
  }

  isAvailable(): boolean {
    return this.client.isAvailable();
  }

  async handshake(): Promise<{ generation: string; protocolVersion: number }> {
    return { generation: this.generation, protocolVersion: 11 };
  }

  async dispose(): Promise<void> {
    this.clearCompatibilityTurnLeases();
    this.removeProcessExitHandler();
    this.notificationStream?.cancel();
    this.notificationStream = null;
    this.notificationHandlers.clear();
  }

  onNotification(handler: HostNotificationHandler): () => void {
    this.notificationHandlers.add(handler);
    if (!this.notificationStream) {
      const stream = this.client.subscribeNotifications();
      this.notificationStream = stream;
      stream.on("data", (event) => {
        let params: unknown = {};
        try {
          params = event.paramsJson ? JSON.parse(event.paramsJson) : {};
        } catch {
          return;
        }
        for (const listener of this.notificationHandlers) listener(event.method, params);
      });
      stream.once("close", () => {
        if (this.notificationStream === stream) this.notificationStream = null;
      });
    }
    return () => {
      this.notificationHandlers.delete(handler);
      if (!this.notificationHandlers.size) {
        this.notificationStream?.cancel();
        this.notificationStream = null;
      }
    };
  }

  onExit(handler: ProcessExitHandler): () => void {
    return this.localHostProcess.onExit(handler);
  }

  // biome-ignore lint/suspicious/noExplicitAny: one dispatcher forwards ~150 differently shaped RPC payloads, each narrowed by the typed LocalHostClient method it reaches.
  async call<T = unknown>(method: string, params: any = {}, timeoutMs?: number): Promise<T> {
    if (timeoutMs === undefined) return this.dispatchCall<T>(method, params);
    return this.client.withCallTimeout(timeoutMs, () => this.dispatchCall<T>(method, params));
  }

  // biome-ignore lint/suspicious/noExplicitAny: one dispatcher forwards ~150 differently shaped RPC payloads, each narrowed by the typed LocalHostClient method it reaches.
  private async dispatchCall<T = unknown>(method: string, params: any = {}): Promise<T> {
    switch (method) {
      case "settings.get": {
        const settings = await this.client.getSettings();
        return { ...DEFAULT_SETTINGS, ...settings } as T;
      }

      case "settings.set": {
        const settings = await this.client.setSettings(params || {});
        return { ...DEFAULT_SETTINGS, ...settings } as T;
      }

      case "providers.list": {
        const includeDisabled = Boolean(params?.includeDisabled);
        const { providers } = await this.client.listProviders(includeDisabled);
        return { providers: providers.map((provider) => toRuntimeProvider(provider, this.warn)) } as T;
      }

      case "providers.get": {
        const { provider, found } = await this.client.getProvider(params.id);
        return {
          provider: found && provider ? toRuntimeProvider(provider, this.warn) : undefined,
        } as T;
      }

      case "providers.create": {
        const { provider } = await this.client.createProvider({
          name: params.name,
          vendorKey: params.vendorKey,
          baseUrl: params.baseUrl,
          apiStyle: params.apiStyle,
          authKind: params.authKind,
          secretValue: params.secretValue,
          modelsJson:
            typeof params.models === "object"
              ? JSON.stringify(params.models)
              : params.modelsJson,
          defaultModelId: params.defaultModelId,
          configJson:
            typeof params.config === "object"
              ? JSON.stringify(params.config)
              : params.configJson,
          enabled: params.enabled !== false,
        });
        return { provider: toRuntimeProvider(provider, this.warn) } as T;
      }

      case "providers.update": {
        const { provider } = await this.client.updateProvider({
          id: params.id,
          name: params.name,
          vendorKey: params.vendorKey,
          baseUrl: params.baseUrl,
          apiStyle: params.apiStyle,
          authKind: params.authKind,
          secretValue: params.secretValue,
          modelsJson:
            typeof params.models === "object"
              ? JSON.stringify(params.models)
              : params.modelsJson,
          defaultModelId: params.defaultModelId,
          configJson:
            typeof params.config === "object"
              ? JSON.stringify(params.config)
              : params.configJson,
          enabled: params.enabled,
        });
        return { provider: toRuntimeProvider(provider, this.warn) } as T;
      }

      case "providers.syncPluginProviders": {
        const { providers } = await this.client.syncPluginProviders({
          pluginId: params.pluginId,
          providers: Array.isArray(params.providers) ? params.providers : [],
          enabled: params.enabled !== false,
          deleteAll: params.deleteAll === true,
        });
        return {
          providers: providers.map((provider) => toRuntimeProvider(provider, this.warn)),
        } as T;
      }

      case "providers.delete": {
        const res = await this.client.deleteProvider(params.id);
        return res as T;
      }

      case "providers.getSecret": {
        const res = await this.client
          .resolveProviderSecret({
            sessionId: "",
            providerId: params.id,
            purpose: "model.completion",
            turnId: "",
            runtimeGeneration: 0,
            owner: "",
            leaseToken: "",
            principal: "electron-main",
          })
          .catch(() => null);
        return { value: res?.secretValue || undefined } as T;
      }

      case "providers.setSecret": {
        const res = await this.client.setProviderSecret(
          params.id,
          params.secretValue ?? "",
        );
        return res as T;
      }

      case "providers.cacheModels": {
        const result = await this.client.cacheProviderModels(
          String(params.providerId ?? ""),
          Array.isArray(params.models) ? params.models : [],
          Boolean(params.complete),
          { expectedBaseUrl: params.expectedBaseUrl, expectedApiStyle: params.expectedApiStyle },
        );
        return result as T;
      }
      case "providers.testConnection": {
        const { provider, found } = await this.client.getProvider(String(params.id ?? ""));
        if (!found || !provider) {
          throw Object.assign(new Error("provider not found"), {
            errorCode: "NOT_FOUND",
          });
        }
        return {
          ok: Boolean(provider.hasSecret || provider.authKind === "none"),
          provider: toRuntimeProvider(provider, this.warn),
        } as T;
      }
      case "providers.listModels":
        return await this.client.listProviderModels(params.providerId) as T;

      case "mcp.list":
      case "mcp.active": {
        const { servers } = await this.client.listMcpServers({
          projectPath: params?.projectPath,
          includeDisabled: params?.includeDisabled,
        });
        return { servers } as T;
      }

      case "mcp.upsert": {
        const serverDef = params.server ?? params;
        const { server } = await this.client.setMcpServer(serverDef);
        return { server } as T;
      }

      case "mcp.transfer":
        return await this.client.executeDesktopRpc<T>(method, params);

      case "mcp.delete": {
        const res = await this.client.deleteMcpServer(params.id);
        return res as T;
      }

      case "mcp.remove": {
        const res = await this.client.deleteMcpServer(String(params.id ?? ""));
        return res as T;
      }

      case "mcp.setEnabled":
      case "mcp.setScope": {
        const id = String(params.id ?? "");
        const existing = await this.client.getMcpServer(id);
        if (!existing.found || !existing.server) {
          throw Object.assign(new Error(`MCP server not found: ${id}`), {
            errorCode: "NOT_FOUND",
          });
        }
        const server = existing.server;
        const updated = await this.client.setMcpServer({
          ...server,
          ...(method === "mcp.setEnabled"
            ? { enabled: Boolean(params.enabled) }
            : {
                level: params.scope === "project" ? "project" : "global",
                projectPath: typeof params.projectPath === "string" ? params.projectPath : server.projectPath,
              }),
        });
        return { server: updated.server } as T;
      }

      case "session.list": {
        const res = await this.client.listSessions(params);
        return {
          sessions: res.sessions.map((s) => toRuntimeSession(s)),
        } as T;
      }

      case "session.get": {
        const s = await this.client.getSession(params.id);
        return { session: toRuntimeSession(s) } as T;
      }

      case "session.configure": {
        const id = String(params?.id ?? "");
        const s = await this.client.getSession(id);
        const meta = await this.client.executeDesktopRpc<Record<string, unknown>>(method, { ...params, id });
        const hostMeta = readHostSessionConfiguration(s);

        return {
          session: toRuntimeSession(s, {
            ...meta,
            ...(typeof hostMeta.createdBySessionId === "string"
              ? { createdBySessionId: hostMeta.createdBySessionId }
              : {}),
          }),
        } as T;
      }

      case "session.create": {
        const s = await this.client.createSession(
          params.projectPath ?? "",
          params.title ?? "",
          undefined,
          params.isolated === true,
          {
            mode: params.mode,
            providerId: params.providerId,
            modelId: params.modelId,
            thinkingLevel: params.thinkingLevel,
            permissionMode: params.permissionMode,
            fastMode: params.fastMode,
          },
        );
        return { session: toRuntimeSession(s) } as T;
      }

      case "session.beginTurn": {
        const turn = await this.client.executeDesktopRpc<HostTurnAdmission>(method, params);
        if (turn.found && turn.turnId && turn.sessionId && turn.owner && turn.leaseToken &&
          Number.isFinite(turn.runtimeGeneration) && Number.isFinite(turn.leaseExpiresAtMs)) {
          this.trackCompatibilityTurn(turn);
        }
        return { turnId: turn.turnId } as T;
      }

      case "session.endTurn": {
        const turnId = String(params?.turnId ?? "");
        const lease = this.compatibilityTurnLeases.get(turnId);
        if (lease?.timer) clearTimeout(lease.timer);
        this.compatibilityTurnLeases.delete(turnId);
        await lease?.renewal?.catch(() => {});
        return await this.client.executeDesktopRpc<T>(method, params);
      }

      case "session.moveProject": {
        const session = await this.client.moveSessionProject(
          String(params.sessionId ?? ""),
          String(params.projectPath ?? ""),
        );
        return { session: toRuntimeSession(session) } as T;
      }

      case "session.delete":
        return (await this.client.deleteSession(params.id, params.mode)) as T;

      case "session.rename":
        await this.client.renameSession(params.id, params.title);
        return { ok: true } as T;

      case "session.getScratchPath": {
        const sessionId = String(params.sessionId ?? "");
        if (!sessionId || !/^[a-zA-Z0-9_-]+$/.test(sessionId)) {
          throw Object.assign(new Error("invalid session id"), { errorCode: "INVALID_PARAMS" });
        }
        return { path: join(this.dataDir, "scratch", sessionId) } as T;
      }

      case "session.queueList":
        return await this.client.queueList(params.sessionId) as T;

      case "session.queuePush": {
        const content = String(params.content ?? "");
        const inputHash = String(params.inputHash ?? createHash("sha256").update(content).digest("hex"));
        return await this.client.queuePush({
          id: typeof params.id === "string" ? params.id : undefined,
          sessionId: String(params.sessionId ?? ""),
          principal: String(params.principal ?? "user"),
          idempotencyKey: typeof params.idempotencyKey === "string" ? params.idempotencyKey : undefined,
          inputHash,
          content,
          attachments: params.attachments,
          sessionMessageId: typeof params.sessionMessageId === "string" ? params.sessionMessageId : undefined,
          userMessageId: typeof params.userMessageId === "string" ? params.userMessageId : undefined,
          voiceOrigin: params.voiceOrigin,
          permissionMode: String(params.permissionMode ?? "ask"),
        }) as T;
      }

      case "session.queueRemove":
        return await this.client.queueRemove(String(params.id ?? "")) as T;

      case "session.queuePrioritize":
        return await this.client.queuePrioritize(String(params.id ?? "")) as T;

      case "session.queueReorder":
        return await this.client.queueReorder(String(params.id ?? ""), params.direction === "down" ? "down" : "up") as T;

      case "session.saveActiveRevision":
      case "session.truncateFrom":
      case "session.deriveTitle":
      case "session.import":
      case "session.replaceMessages":
      case "session.deleteMessage":
      case "session.retractPendingPrompt":
      case "session.saveRevision":
      case "session.listRevisions":
      case "session.activateRevision":
      case "session.fork":
      case "search.context":
      case "stats.getTokenUsageHistory":
      case "todos.get":
      case "permissions.resolve":
      case "projects.remove":
      case "worktree.probe":
      case "worktree.preview":
      case "worktree.merge":
      case "worktree.behind":
      case "worktree.behindAll":
      case "worktree.sync":
      case "worktree.pendingWork":
      case "worktree.setupLog":
      case "worktree.setupCommand.get":
      case "worktree.setupCommand.set":
      case "worktree.location":
      case "session.collaboration.spawn":
      case "session.collaboration.send":
      case "session.collaboration.message":
      case "session.collaboration.pending":
      case "session.collaboration.cancel":
      case "session.collaboration.fail":
      case "session.collaboration.bind":
      case "session.collaboration.settle":
      case "session.collaboration.list":
      case "session.collaboration.result":
      case "session.collaboration.status":
        return await this.client.executeDesktopRpc<T>(method, params);

      case "session.appendMessage":
        return await this.client.appendMessage({
          sessionId: String(params.sessionId ?? ""),
          turnId: typeof params.turnId === "string" ? params.turnId : undefined,
          message: params.message,
        }) as T;

      case "session.recordUsage":
        return await this.client.recordUsage({
          sessionId: String(params.sessionId ?? ""),
          turnId: String(params.turnId ?? ""),
          usage: params.usage,
        }) as T;

      case "session.saveInflightMessage":
        return await this.client.saveInflightMessage({
          sessionId: String(params.sessionId ?? ""),
          turnId: typeof params.turnId === "string" ? params.turnId : undefined,
          message: params.message,
        }) as T;

      case "session.recoverInflightMessages":
        return await this.client.recoverInflightMessages() as T;

      case "network.configureSystemProxyRelay":
        return await this.client.executeDesktopRpc<T>(method, params);

      case "visualizations.readFragment":
      case "backgroundTasks.list":
      case "backgroundTasks.output":
      case "backgroundTasks.stop":
        return await this.client.executeDesktopRpc<T>(method, params);

      case "plans.enter":
        return this.client.enterPlan(params) as T;
      case "plans.submit":
        return this.client.submitPlan(params) as T;
      case "plans.pending":
        return this.client.getPendingPlans(String(params?.sessionId ?? "")) as T;
      case "plans.resolve":
        return this.client.resolvePlan(params) as T;
      case "plans.claimExecution":
        return this.client.claimPlanExecution(String(params.executionId)) as T;
      case "plans.finishExecution":
        return this.client.finishPlanExecution(
          String(params.executionId),
          params.status,
          params.errorCode,
        ) as T;
      case "plans.queuedExecutions":
        return this.client.listQueuedPlanExecutions(params.sessionId) as T;
      case "plans.abort":
        return this.client.abortPlan(String(params?.sessionId ?? "")) as T;

      case "scheduled.list":
        return this.client.listScheduledTasks() as T;
      case "scheduled.import":
        return await this.client.executeDesktopRpc<T>(method, params);
      case "scheduled.create":
        return this.client.createScheduledTask(params) as T;
      case "scheduled.update":
        return this.client.updateScheduledTask(params) as T;
      case "scheduled.delete":
        return this.client.deleteScheduledTask(params.id) as T;
      case "scheduled.run":
        return this.client.runScheduledTask(
          params.id,
          Boolean(params.automatic),
          params.nowMs,
        ) as T;
      case "scheduled.due":
        return this.client.getDueScheduledTasks(params.nowMs) as T;
      case "scheduled.finishRun":
        return this.client.finishScheduledTaskRun(
          params.runId,
          params.status,
          params.errorCode,
        ) as T;
      case "scheduled.listRuns":
        return this.client.listScheduledTaskRuns(params) as T;

      case "commandShells.list":
        const defaultShell = {
          id: process.platform === "win32" ? "windows-powershell" : "bash",
          label: process.platform === "win32" ? "Windows PowerShell" : "Bash",
          dialect: process.platform === "win32" ? "powershell" : "posix",
          available: true,
          isDefault: true,
        };
        return {
          configuredId: null,
          effective: defaultShell,
          fallback: false,
          choices: [defaultShell],
          shells: [defaultShell],
        } as T;

      case "workspace.get":
        return { workspace: (await this.client.getState("workspace", "current")) ?? null } as T;

      case "workspace.set": {
        const path = String(params?.path ?? "");
        const name = path ? path.split(/[/\\]/).filter(Boolean).pop() || path : "";
        const workspace = path ? { path, name } : null;
        await this.client.updateState("workspace", "current", workspace);
        return { workspace } as T;
      }

      case "workspace.clear":
        await this.client.deleteState("workspace", "current");
        return { ok: true } as T;

      case "projects.list": {
        const res = await this.client.listSessions();
        const paths = new Set<string>();
        for (const s of res.sessions) {
          if (s.projectRoot?.trim()) paths.add(s.projectRoot.trim());
        }
        const ws = await this.call<{ workspace: { path: string } | null }>("workspace.get");
        if (ws?.workspace?.path) paths.add(ws.workspace.path);
        return {
          projects: [...paths].map((p) => ({
            path: p,
            name: p.split(/[/\\]/).filter(Boolean).pop() || p,
          })),
        } as T;
      }

      case "app.health": {
        const h = await this.client.health();
        return { ok: true, status: (h as { status?: string }).status ?? "ok" } as T;
      }

      case "app.getVersion":
        return {
          name: "loom-local-host",
          version: APP_VERSION,
          protocolVersion: 11,
        } as T;

      case "app.handshake":
        return { generation: this.generation, protocolVersion: 11 } as T;

      case "project.groups.list": {
        const local = await this.client.listProjectGroups();
        return {
          groups: (local.groups ?? []).map((g) => ({
            id: g.id,
            name: g.name,
            primaryPath: g.primaryPath,
            roots: g.roots,
            createdAt: g.createdAtMs,
            updatedAt: g.updatedAtMs,
            pinned: g.pinned,
            lastOpenedAt: g.lastOpenedAtMs,
            legacy: g.legacy,
            detachedPaths: g.detachedPaths,
          })),
        } as T;
      }

      case "project.memory.get":
      case "project.memory.set":
        return await this.client.executeDesktopRpc<T>(method, params);

      case "providers.reorder":
        return await this.client.reorderProviders({
          id: String(params.id ?? ""),
          targetId: String(params.targetId ?? ""),
          placement: params.placement === "after" ? "after" : "before",
        }) as T;

      case "secrets.set":
        return await this.client.setSecret(String(params.secretRef ?? ""), String(params.value ?? "")) as T;
      case "secrets.delete":
        return await this.client.deleteSecret(String(params.secretRef ?? "")) as T;
      case "secrets.has":
        return await this.client.hasSecret(String(params.secretRef ?? "")) as T;

      case "app.getOnboarding":
        return { completed: true } as T;

      case "notification.list":
        return await this.client.listNotifications(params) as T;
      case "notification.markRead":
        return await this.client.markNotificationRead(String(params.id ?? "")) as T;
      case "notification.markAllRead":
        return await this.client.markAllNotificationsRead() as T;
      case "notification.clear":
        return await this.client.clearNotifications() as T;

      case "plugins.list":
      case "plugins.enable":
      case "plugins.disable":
      case "plugins.uninstall":
      case "plugins.setAutoUpdate":
      case "plugins.setLocale":
      case "plugins.setScope":
      case "plugins.loadDev":
      case "plugins.installFromPackage":
      case "plugins.installFromPath":
      case "market.install":
      case "market.cancelInstall":
      case "market.applyUpdates":
      case "market.refresh":
      case "market.search":
      case "market.getDetail":
      case "market.checkUpdates":
      case "market.reviewSummaries":
      case "market.reviewTickers":
      case "market.reviews":
      case "review.rollback":
        return await this.client.executeDesktopRpc<T>(method, params);

      case "skills.list":
      case "skills.create":
      case "skills.import":
      case "skills.update":
      case "skills.remove":
      case "skills.setEnabled":
      case "skills.setScope":
      case "skills.setBuiltinEnabled":
      case "skills.read":
      case "skills.transfer":
      case "skills.active":
      case "skills.disabledBuiltins":
      case "agents.list":
      case "agents.create":
      case "agents.update":
      case "agents.remove":
      case "agents.setEnabled":
      case "agents.setScope":
      case "agents.setBuiltinEnabled":
      case "agents.disabledBuiltins":
      case "agents.active":
      case "agents.read":
        return await this.client.executeDesktopRpc<T>(method, params);

      case "secrets.getForRuntime":
        return await this.client.getSecret(String(params.secretRef ?? "")) as T;

      case "search.sessions": {
        const res = await this.client.searchSessions(
          params.query,
          params.offset,
          params.limit,
          params.includeArchived,
        );
        return res as T;
      }

      case "window.setNativeCornerPreference":
      case "keyboard.setGlobalShortcut":
        throw Object.assign(new Error(`desktop RPC is not implemented on Local Host: ${method}`), {
          errorCode: "CAPABILITY_UNAVAILABLE",
        });

      default:
        throw Object.assign(new Error(`desktop RPC is not implemented on Local Host: ${method}`), {
          errorCode: "CAPABILITY_UNAVAILABLE",
        });
    }
  }

  private trackCompatibilityTurn(admission: HostTurnAdmission): void {
    const lease: CompatibilityTurnLease = { admission };
    this.compatibilityTurnLeases.set(admission.turnId, lease);
    const schedule = (): void => {
      if (this.compatibilityTurnLeases.get(admission.turnId) !== lease) return;
      lease.timer = setTimeout(() => {
        lease.renewal = this.client.renewTurnLease(lease.admission).then((renewed) => {
          if (this.compatibilityTurnLeases.get(admission.turnId) !== lease) return;
          lease.admission = renewed;
          schedule();
        });
        void lease.renewal.catch(() => {
          this.compatibilityTurnLeases.delete(admission.turnId);
        });
      }, Math.max(1, Math.floor((lease.admission.leaseExpiresAtMs - Date.now()) / 3)));
    };
    schedule();
  }

  private clearCompatibilityTurnLeases(): void {
    for (const lease of this.compatibilityTurnLeases.values()) {
      if (lease.timer) clearTimeout(lease.timer);
    }
    this.compatibilityTurnLeases.clear();
  }
}
