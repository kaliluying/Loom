import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  PythonHostClient,
  HostProviderRecord,
} from "./python-host-client.ts";
import type { PythonHostProcess } from "./python-host-process.ts";
import type { HostNotificationHandler, ProcessExitHandler } from "./host-process.ts";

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

function toRuntimeProvider(p: HostProviderRecord) {
  let models: unknown[] = [];
  try {
    if (p.modelsJson) models = JSON.parse(p.modelsJson);
  } catch {}
  if (Array.isArray(models)) {
    models = models.map((m: any) => ({
      ...m,
      contextWindow: m.contextWindow ?? 128_000,
      maxTokens: m.maxTokens ?? m.maxOutputTokens ?? 4_096,
      thinkingLevels: Array.isArray(m.thinkingLevels) ? m.thinkingLevels : [],
      defaultThinkingLevel: m.defaultThinkingLevel ?? null,
    }));
  }
  let config: Record<string, unknown> = {};
  try {
    if (p.configJson) config = JSON.parse(p.configJson);
  } catch {}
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
    headers: config.headers as Record<string, string> | undefined,
    supportsVision: config.supportsVision as boolean | undefined,
  };
}

export class PythonHostBridge {
  readonly generation = randomUUID();
  readonly binaryPath = "python-host";
  private readonly dataDir: string;
  private readonly client: PythonHostClient;
  private readonly pythonProcess: PythonHostProcess;
  private db: DatabaseSync | null = null;

  constructor(
    dataDir: string,
    client: PythonHostClient,
    pythonProcess: PythonHostProcess,
  ) {
    this.dataDir = dataDir;
    this.client = client;
    this.pythonProcess = pythonProcess;
  }

  private getDb(): DatabaseSync {
    if (!this.db) {
      const dir = join(this.dataDir, "python-host");
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const dbPath = join(dir, "host.sqlite");
      this.db = new DatabaseSync(dbPath);
      this.db.exec(
        `CREATE TABLE IF NOT EXISTS kv (
          ns TEXT NOT NULL,
          key TEXT NOT NULL,
          value_json TEXT NOT NULL,
          updated_at INTEGER NOT NULL,
          PRIMARY KEY (ns, key)
        )`,
      );
    }
    return this.db;
  }

  isAvailable(): boolean {
    return this.client.isAvailable();
  }

  async handshake(): Promise<{ generation: string; protocolVersion: number }> {
    return { generation: this.generation, protocolVersion: 11 };
  }

  async dispose(): Promise<void> {
    if (this.db) {
      try {
        this.db.close();
      } catch {}
      this.db = null;
    }
  }

  onNotification(_handler: HostNotificationHandler): () => void {
    return () => {};
  }

  onExit(handler: ProcessExitHandler): () => void {
    return this.pythonProcess.onExit(handler);
  }

  async call<T = unknown>(method: string, params: any = {}, _timeoutMs?: number): Promise<T> {
    switch (method) {
      case "settings.get": {
        const row = this.getDb()
          .prepare("SELECT value_json FROM kv WHERE ns = ? AND key = ?")
          .get("app", "app") as { value_json: string } | undefined;
        if (!row) return DEFAULT_SETTINGS as T;
        try {
          const parsed = JSON.parse(row.value_json);
          return { ...DEFAULT_SETTINGS, ...parsed } as T;
        } catch {
          return DEFAULT_SETTINGS as T;
        }
      }

      case "settings.set": {
        const current = await this.call<Record<string, unknown>>("settings.get");
        const merged = { ...current, ...(params || {}) };
        this.getDb()
          .prepare(
            "INSERT OR REPLACE INTO kv (ns, key, value_json, updated_at) VALUES (?, ?, ?, ?)",
          )
          .run("app", "app", JSON.stringify(merged), Date.now());
        return merged as T;
      }

      case "providers.list": {
        const includeDisabled = Boolean(params?.includeDisabled);
        const { providers } = await this.client.listProviders(includeDisabled);
        return { providers: providers.map(toRuntimeProvider) } as T;
      }

      case "providers.get": {
        const { provider, found } = await this.client.getProvider(params.id);
        return {
          provider: found && provider ? toRuntimeProvider(provider) : undefined,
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
        return { provider: toRuntimeProvider(provider) } as T;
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
        return { provider: toRuntimeProvider(provider) } as T;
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

      case "providers.cacheModels":
      case "providers.listModels":
        return { models: [] } as T;

      case "mcp.list":
      case "mcp.active": {
        const { servers } = await this.client.listMcpServers({
          projectPath: params?.projectPath,
          includeDisabled: params?.includeDisabled,
        });
        return { servers } as T;
      }

      case "mcp.upsert":
      case "mcp.transfer": {
        const serverDef = params.server ?? params;
        const { server } = await this.client.setMcpServer(serverDef);
        return { server } as T;
      }

      case "mcp.delete": {
        const res = await this.client.deleteMcpServer(params.id);
        return res as T;
      }

      case "session.list": {
        const res = await this.client.listSessions(params);
        return {
          sessions: res.sessions.map((s) => ({
            id: s.id,
            title: s.title,
            projectPath: s.projectRoot,
            createdAt: new Date(s.createdAtMs).toISOString(),
            updatedAt: new Date(s.updatedAtMs).toISOString(),
            mode: s.mode || "agent",
            messageCount: s.messageCount,
            scheduledRun: Boolean(s.scheduledRun),
          })),
        } as T;
      }

      case "session.get": {
        const s = await this.client.getSession(params.id);
        const metaRow = this.getDb()
          .prepare("SELECT value_json FROM kv WHERE ns = ? AND key = ?")
          .get("session_meta", params.id) as { value_json: string } | undefined;
        let meta: Record<string, unknown> = {};
        if (metaRow) {
          try { meta = JSON.parse(metaRow.value_json); } catch {}
        }
        return {
          session: {
            id: s.id,
            title: s.title,
            projectPath: s.projectRoot,
            createdAt: new Date(s.createdAtMs).toISOString(),
            updatedAt: new Date(s.updatedAtMs).toISOString(),
            mode: meta.mode ?? s.mode ?? "agent",
            messageCount: s.messageCount,
            scheduledRun: Boolean(s.scheduledRun),
            messages: s.messagesJson
              ? s.messagesJson.map((j) => JSON.parse(j))
              : [],
            providerId: meta.providerId ?? null,
            modelId: meta.modelId ?? null,
            thinkingLevel: meta.thinkingLevel ?? "off",
            permissionMode: meta.permissionMode ?? s.permissionMode ?? "inherit",
            fastMode: Boolean(meta.fastMode),
          },
        } as T;
      }

      case "session.configure": {
        const id = String(params?.id ?? "");
        const s = await this.client.getSession(id);
        const metaRow = this.getDb()
          .prepare("SELECT value_json FROM kv WHERE ns = ? AND key = ?")
          .get("session_meta", id) as { value_json: string } | undefined;
        let meta: Record<string, unknown> = {};
        if (metaRow) {
          try { meta = JSON.parse(metaRow.value_json); } catch {}
        }
        if (params.providerId !== undefined) meta.providerId = params.providerId;
        if (params.modelId !== undefined) meta.modelId = params.modelId;
        if (params.thinkingLevel !== undefined) meta.thinkingLevel = params.thinkingLevel;
        if (params.mode !== undefined) meta.mode = params.mode;
        if (params.permissionMode !== undefined) meta.permissionMode = params.permissionMode;
        if (params.fastMode !== undefined) meta.fastMode = params.fastMode;
        this.getDb()
          .prepare(
            "INSERT OR REPLACE INTO kv (ns, key, value_json, updated_at) VALUES (?, ?, ?, ?)",
          )
          .run("session_meta", id, JSON.stringify(meta), Date.now());

        return {
          session: {
            id: s.id,
            title: s.title,
            projectPath: s.projectRoot,
            createdAt: new Date(s.createdAtMs).toISOString(),
            updatedAt: new Date(s.updatedAtMs).toISOString(),
            mode: meta.mode ?? s.mode ?? "agent",
            messageCount: s.messageCount,
            scheduledRun: Boolean(s.scheduledRun),
            messages: s.messagesJson
              ? s.messagesJson.map((j) => JSON.parse(j))
              : [],
            providerId: meta.providerId ?? null,
            modelId: meta.modelId ?? null,
            thinkingLevel: meta.thinkingLevel ?? "off",
            permissionMode: meta.permissionMode ?? s.permissionMode ?? "inherit",
            fastMode: Boolean(meta.fastMode),
          },
        } as T;
      }

      case "session.create": {
        const s = await this.client.createSession(
          params.projectPath ?? "",
          params.title ?? "",
        );
        return { session: s } as T;
      }

      case "session.delete":
        return (await this.client.deleteSession(params.id, params.mode)) as T;

      case "session.rename":
        return (await this.client.renameSession(params.id, params.title)) as T;

      case "session.getScratchPath":
        return { path: join(this.dataDir, "scratch", params.id) } as T;

      case "session.queueList":
        return { entries: [] } as T;

      case "session.queueRemove":
        return { ok: true } as T;

      case "session.saveActiveRevision":
        return { saved: null } as T;

      case "session.recoverInflightMessages":
      case "session.recordUsage":
      case "session.appendMessage":
      case "network.configureSystemProxyRelay":
        return { ok: true } as T;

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
        const row = this.getDb()
          .prepare("SELECT value_json FROM kv WHERE ns = ? AND key = ?")
          .get("workspace", "current") as { value_json: string } | undefined;
        if (!row) return { workspace: null } as T;
        try {
          return { workspace: JSON.parse(row.value_json) } as T;
        } catch {
          return { workspace: null } as T;
        }

      case "workspace.set": {
        const path = String(params?.path ?? "");
        const name = path ? path.split(/[/\\]/).filter(Boolean).pop() || path : "";
        const workspace = path ? { path, name } : null;
        this.getDb()
          .prepare(
            "INSERT OR REPLACE INTO kv (ns, key, value_json, updated_at) VALUES (?, ?, ?, ?)",
          )
          .run("workspace", "current", JSON.stringify(workspace), Date.now());
        return { workspace } as T;
      }

      case "workspace.clear":
        this.getDb()
          .prepare("DELETE FROM kv WHERE ns = ? AND key = ?")
          .run("workspace", "current");
        return { ok: true } as T;

      case "projects.list": {
        const res = await this.client.listSessions().catch(() => ({ sessions: [] }));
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

      case "projects.remove":
        return { removed: true, sessionsRemoved: 0 } as T;

      case "worktree.location":
        return { path: undefined } as T;

      case "app.health": {
        const h = await this.client.health().catch(() => ({ status: "ok" }));
        return { ok: true, status: (h as { status?: string }).status ?? "ok" } as T;
      }

      case "app.getVersion":
        return {
          name: "pi-desktop-host-core",
          version: "0.21.0",
          protocolVersion: 11,
        } as T;

      case "app.handshake":
        return { generation: this.generation, protocolVersion: 11 } as T;

      case "project.groups.list": {
        const local = await this.client.listProjectGroups().catch(() => ({ groups: [] }));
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

      case "providers.reorder":
        return { moved: true } as T;

      case "secrets.set":
      case "secrets.delete":
      case "secrets.has":
        return { ok: true, has: true } as T;

      case "app.getOnboarding":
        return { completed: true } as T;

      case "permissions.resolve":
        return { ok: true } as T;

      case "notification.list":
      case "notification.markRead":
      case "notification.markAllRead":
      case "notification.clear":
        return { ok: true, notifications: [] } as T;

      case "plugins.list":
      case "plugins.enable":
      case "plugins.disable":
      case "plugins.uninstall":
      case "plugins.setAutoUpdate":
      case "plugins.setLocale":
      case "plugins.loadDev":
      case "plugins.installFromPackage":
      case "plugins.installFromPath":
        return { plugins: [], plugin: null, result: { ok: true }, ok: true } as T;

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
        return {
          result: { ok: true },
          results: [],
          plugins: [],
          cancelled: true,
          id: params?.id,
          reviews: [],
          summaries: {},
          tickers: {},
        } as T;

      case "skills.list":
      case "skills.create":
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
        return {
          skills: [],
          skill: null,
          disabled: [],
          subagents: [],
          subagent: null,
          agents: [],
          result: { ok: true },
          ok: true,
        } as T;

      case "project.group.createRemote":
        return { group: null } as T;

      case "secrets.getForRuntime":
        return { value: null } as T;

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
      case "visualizations.readFragment":
      case "tools.remoteComplete":
      case "tools.workspaceExecute":
      case "tools.workspaceAbort":
      case "session.collaboration.fail":
      case "session.collaboration.settle":
      case "session.collaboration.list":
      case "session.collaboration.result":
      case "session.deriveTitle":
      case "session.saveRevision":
      case "session.listRevisions":
      case "search.context":
      case "review.rollback":
      case "stats.getTokenUsageHistory":
        return {
          ok: true,
          enabled: false,
          fragment: null,
          moved: true,
          updated: true,
          revision: null,
          revisions: [],
          todos: [],
          matches: [],
          results: [],
          history: [],
          records: [],
        } as T;

      case "session.fork":
        throw Object.assign(new Error("session fork is not available on Python Host"), {
          errorCode: "CAPABILITY_UNAVAILABLE",
        });

      case "todos.get":
        return {
          sessionId: String(params?.sessionId ?? ""),
          todos: [],
          revision: 0,
          updatedAt: Date.now(),
        } as T;

      case "backgroundTasks.list":
        return { tasks: [] } as T;

      case "backgroundTasks.output":
        return { output: "" } as T;

      case "backgroundTasks.stop":
        return { ok: true, found: false } as T;

      case "session.collaboration.status":
        return {
          sessionId: String(params?.sessionId ?? ""),
          title: "",
          status: "idle",
          observedAt: new Date().toISOString(),
          recentExchanges: [],
        } as T;

      default:
        console.warn(`[PythonHostBridge] unhandled method: ${method}`);
        return { ok: true } as T;
    }
  }
}
