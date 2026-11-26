import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { getModuleDirectory } from "./module-path.ts";
import * as grpc from "@grpc/grpc-js";
import * as protoLoader from "@grpc/proto-loader";
import { ErrorCodes } from "@pi-desktop/shared";
import type {
  ToolArtifactMetadata,
  UiMessage,
  ToolArtifactReadInput,
  PlanProposal,
  PlanExecution,
  PlanResolveRequest,
  PlanResolutionResult,
  PlansPendingResult,
  PlanExecutionFinishStatus,
  ScheduledTask,
  ScheduledTaskRun,
  ScheduledTaskSchedule,
} from "@pi-desktop/shared";

const PROTOCOL_VERSION = 1;
const PROTO_RELATIVE_PATH = "agent_host/v1/host.proto";

export type PythonHostClientOptions = {
  socketPath: string;
  authToken: string;
  protoPath?: string;
  connectTimeoutMs?: number;
  callTimeoutMs?: number;
};

export type HostHealth = {
  status: string;
  hostVersion: string;
  protocolVersion: number;
};

export type HostHandshake = {
  protocolVersion: number;
  hostVersion: string;
  serverPrincipal: string;
  capabilities: string[];
};

export type HostSessionReadWindow = {
  messageBefore?: number;
  messageAround?: string;
  messageLimit?: number;
  contentLimit?: number;
};

export type HostSession = {
  id: string;
  projectRoot: string;
  title: string;
  status: string;
  createdAtMs: number;
  updatedAtMs: number;
  messagesJson?: string[];
  messageCount: number;
  deletedAtMs?: number;
  compactionsJson?: string[];
  mode?: string;
  permissionMode?: string;
  scheduledRun?: boolean;
  worktreeJson?: string;
  messageStart?: number;
  messageEnd?: number;
  hasMoreBefore?: boolean;
  hasMoreAfter?: boolean;
  navigationParentJson?: string;
  activeTurnId?: string;
  activeTurnStatus?: string;
};

export type HostSessionMessageMatch = {
  messageId: string;
  role: string;
  createdAt: string;
  snippet: string;
};

export type HostSessionMatch = {
  session: HostSession;
  projectName: string;
  metadataMatch: boolean;
  messageCount: number;
  matches: HostSessionMessageMatch[];
};

export type HostSearchSessionsResponse = {
  hits: HostSessionMatch[];
  nextOffset: number;
  hasMore: boolean;
};

export type HostTurnAdmission = {
  found: boolean;
  turnId: string;
  sessionId: string;
  taskId: string;
  runtimeGeneration: number;
  owner: string;
  leaseToken: string;
  leaseExpiresAtMs: number;
  status: string;
  queuePosition: number;
};

export type HostExecutionTask = {
  sessionId: string;
  turnId: string;
  taskId: string;
  parentToolCallId: string;
  runtimeGeneration: number;
  owner: string;
  leaseToken: string;
  leaseExpiresAtMs: number;
  status: string;
  report: string;
  errorCode: string;
};

export type HostTurnCancellation = {
  turnId: string;
  sessionId: string;
  taskId: string;
  status: string;
  cancellationRequested: boolean;
  runtimeGeneration: number;
  eventRevision: number;
  resultHash: string;
};

export type HostTurnResult = {
  turnId: string;
  sessionId: string;
  taskId: string;
  status: string;
  runtimeGeneration: number;
  messagesJson: string[];
  usageJson?: string;
  notificationJson?: string;
  errorCode?: string;
  resultHash: string;
  eventRevision: number;
};

export type HostCapabilityGrant = {
  id: string;
  sessionId: string;
  projectRoot: string;
  capability: string;
  capabilityClass: string;
  revoked: boolean;
  createdAtMs: number;
};

export type HostToolResult = {
  status: string;
  content: Array<{ kind: string; text: string; json?: string }>;
  truncated: boolean;
  eventRevision: number;
  resultHash: string;
  errorCode?: string;
  artifact?: ToolArtifactMetadata;
};

export type HostSnapshot = {
  sessionId: string;
  eventRevision: number;
  session: HostSession;
  events: HostEvent[];
  requiresFullRefresh: boolean;
  hasMore: boolean;
  nextRevision: number;
  turns: HostTurnState[];
  tasks: HostExecutionTask[];
};

export type HostTurnState = {
  turnId: string;
  sessionId: string;
  taskId: string;
  status: string;
  runtimeGeneration: number;
  owner: string;
  leaseExpiresAtMs: number;
  errorCode: string;
  resultHash: string;
  queuePosition: number;
};

export type HostEvent = {
  eventId: string;
  revision: number;
  type: string;
  sessionId: string;
  payloadJson: string;
  terminal: boolean;
};

export type HostTransportNotification = {
  method: string;
  paramsJson: string;
};

export type HostProjectGroupRoot = {
  path: string;
  name: string;
  position: number;
};

export type HostProjectGroup = {
  id: string;
  name: string;
  primaryPath: string;
  roots: HostProjectGroupRoot[];
  createdAtMs: number;
  updatedAtMs: number;
  pinned: boolean;
  lastOpenedAtMs: number;
  legacy: boolean;
  detachedPaths: string[];
};

export type HostCredentialRecord = {
  credentialId: string;
  credentialType: "user" | "mcp";
  purpose: string;
  secretRef: string;
  hasSecret: boolean;
  description: string;
  createdAtMs: number;
  updatedAtMs: number;
};

export type HostResolveCredentialRequest = {
  sessionId?: string;
  credentialId: string;
  purpose?: string;
  turnId?: string;
  runtimeGeneration?: number;
  owner?: string;
  leaseToken?: string;
  principal?: string;
};

export type HostResolveCredentialResponse = {
  credentialId: string;
  credentialType: "user" | "mcp";
  purpose: string;
  secretValue: string;
};

export type HostNetworkRequest = {
  sessionId: string;
  url: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  redirectPolicy?: "follow" | "error" | "manual";
  credentialId?: string;
  credentialPurpose?: string;
  allowedDestinations?: string[];
  timeoutMs?: number;
  idempotencyKey?: string;
  turnId?: string;
  runtimeGeneration?: number;
  owner?: string;
  leaseToken?: string;
  principal?: string;
};

export type BrowserActionInput = {
  sessionId: string;
  action: string;
  url?: string;
  path?: string;
  turnId?: string;
  runtimeGeneration?: number;
  owner?: string;
  leaseToken?: string;
  principal?: string;
  idempotencyKey?: string;
  toolCallId?: string;
  targetDetailsJson?: string;
};

export type BrowserActionAdmission = {
  admitted: boolean;
  sessionId: string;
  action: string;
  requiredCapability: string;
  target: string;
  admissionId: string;
  eventRevision: number;
  errorCode: string;
};

export type McpServerRecordProto = {
  id: string;
  label: string;
  transport: string;
  command: string;
  args: string[];
  env: Record<string, string>;
  url: string;
  headers: Record<string, string>;
  timeoutSeconds: number;
  enabled: boolean;
  scopeJson: string;
  description: string;
  level: string;
  projectPath: string;
  createdAtMs: number;
  updatedAtMs: number;
};

export type AdmitMcpToolInput = {
  sessionId: string;
  serverId: string;
  toolName: string;
  argumentsJson?: string;
  turnId?: string;
  runtimeGeneration?: number;
  owner?: string;
  leaseToken?: string;
  principal?: string;
  idempotencyKey?: string;
  toolCallId?: string;
};

export type AdmitMcpToolResponse = {
  admitted: boolean;
  sessionId: string;
  serverId: string;
  toolName: string;
  requiredCapability: string;
  serverPrincipal: string;
  admissionId: string;
  eventRevision: number;
  errorCode?: string;
};


export type AdmitPluginToolInput = {
  sessionId: string;
  pluginId: string;
  toolName: string;
  argumentsJson?: string;
  turnId?: string;
  runtimeGeneration?: number;
  owner?: string;
  leaseToken?: string;
  principal?: string;
  idempotencyKey?: string;
  toolCallId?: string;
};

export type AdmitPluginToolResponse = {
  admitted: boolean;
  sessionId: string;
  pluginId: string;
  toolName: string;
  requiredCapability: string;
  pluginPrincipal: string;
  admissionId: string;
  eventRevision: number;
  errorCode?: string;
};

export type HostNetworkResponse = {
  status: number;
  headers: Record<string, string>;
  body: string;
  finalUrl: string;
  redirectCount: number;
  truncated: boolean;
  resultHash: string;
  errorCode: string;
};

export type HostProviderRecord = {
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
};

export type HostCreateProviderInput = {
  id?: string;
  name: string;
  vendorKey?: string;
  baseUrl?: string;
  apiStyle?: string;
  authKind?: string;
  modelsJson?: string;
  defaultModelId?: string;
  configJson?: string;
  secretValue?: string;
  enabled?: boolean;
};

export type HostUpdateProviderInput = {
  id: string;
  name?: string;
  vendorKey?: string;
  baseUrl?: string;
  apiStyle?: string;
  authKind?: string;
  modelsJson?: string;
  defaultModelId?: string;
  configJson?: string;
  secretValue?: string;
  enabled?: boolean;
};

export type HostResolveProviderSecretRequest = {
  sessionId: string;
  providerId: string;
  purpose?: string;
  turnId?: string;
  runtimeGeneration?: number;
  owner?: string;
  leaseToken?: string;
  principal?: string;
};

export type HostResolveProviderSecretResponse = {
  providerId: string;
  secretValue: string;
  authKind: string;
  baseUrl: string;
  apiStyle: string;
};

export type HostProjectMemory = {
  content: string;
  entries: Array<{ id: string; title: string; content: string }>;
  updatedAt: number;
};

export type HostProjectGroupContext = {
  groupId: string;
  roots: HostProjectGroupRoot[];
  instructions: string;
  memory: HostProjectMemory;
};

export type HostQueueEntry = {
  id: string;
  sessionId: string;
  principal: string;
  idempotencyKey?: string;
  inputHash: string;
  content: string;
  attachments?: unknown;
  sessionMessageId?: string;
  userMessageId?: string;
  voiceOrigin?: unknown;
  permissionMode: string;
  position: number;
  priority?: number;
  createdAt: string;
};

export type HostNotification = {
  id: string;
  kind: string;
  sessionId: string;
  sessionTitle: string;
  turnId: string;
  errorCode?: string;
  createdAt: string;
  readAt?: string | null;
};

type Request = Record<string, unknown>;
type UnaryCallback<T> = (error: grpc.ServiceError | null, response: T) => void;
type UnaryMethod = (
  request: Request,
  metadata: grpc.Metadata,
  options: grpc.CallOptions,
  callback: UnaryCallback<unknown>,
) => grpc.ClientUnaryCall;

type HostStub = grpc.Client & {
  health: UnaryMethod;
  handshake: UnaryMethod;
  createSession: UnaryMethod;
  getSession: UnaryMethod;
  listSessions: UnaryMethod;
  getSettings: UnaryMethod;
  setSettings: UnaryMethod;
  getState: UnaryMethod;
  updateState: UnaryMethod;
  deleteState: UnaryMethod;
  renameSession: UnaryMethod;
  archiveSession: UnaryMethod;
  restoreSession: UnaryMethod;
  deleteSession: UnaryMethod;
  moveSessionProject: UnaryMethod;
  searchSessions: UnaryMethod;
  grantCapability: UnaryMethod;
  revokeCapability: UnaryMethod;
  beginTurn: UnaryMethod;
  renewTurnLease: UnaryMethod;
  reconnectTurn: UnaryMethod;
  enqueueTurn: UnaryMethod;
  startNextTurn: UnaryMethod;
  cancelTurn: UnaryMethod;
  commitTurnResult: UnaryMethod;
  getTurn: UnaryMethod;
  appendMessage: UnaryMethod;
  recordUsage: UnaryMethod;
  saveInflightMessage: UnaryMethod;
  recoverInflightMessages: UnaryMethod;
  queuePush: UnaryMethod;
  queueList: UnaryMethod;
  queueRemove: UnaryMethod;
  queuePrioritize: UnaryMethod;
  queueReorder: UnaryMethod;
  listNotifications: UnaryMethod;
  markNotificationRead: UnaryMethod;
  markAllNotificationsRead: UnaryMethod;
  clearNotifications: UnaryMethod;
  beginTask: UnaryMethod;
  renewTaskLease: UnaryMethod;
  commitTaskResult: UnaryMethod;
  getTask: UnaryMethod;
  executeTool: UnaryMethod;
  readArtifact: UnaryMethod;
  getSnapshot: UnaryMethod;
  listProjectGroups: UnaryMethod;
  createProjectGroup: UnaryMethod;
  updateProjectGroup: UnaryMethod;
  renameProjectGroup: UnaryMethod;
  getProjectGroupMemory: UnaryMethod;
  setProjectGroupMemory: UnaryMethod;
  getProjectGroupInstructions: UnaryMethod;
  setProjectGroupInstructions: UnaryMethod;
  getProjectGroupContext: UnaryMethod;
  replaceProjectGroupSessionRoots: UnaryMethod;
  listProviders: UnaryMethod;
  getProvider: UnaryMethod;
  createProvider: UnaryMethod;
  updateProvider: UnaryMethod;
  deleteProvider: UnaryMethod;
  setProviderSecret: UnaryMethod;
  resolveProviderSecret: UnaryMethod;
  reorderProviders: UnaryMethod;
  listProviderModels: UnaryMethod;
  cacheProviderModels: UnaryMethod;
  setSecret: UnaryMethod;
  deleteSecret: UnaryMethod;
  hasSecret: UnaryMethod;
  getSecret: UnaryMethod;
  setCredential: UnaryMethod;
  getCredential: UnaryMethod;
  deleteCredential: UnaryMethod;
  listCredentials: UnaryMethod;
  resolveCredential: UnaryMethod;
  executeNetworkRequest: UnaryMethod;
  admitBrowserAction: UnaryMethod;
  recordArtifact: UnaryMethod;
  listMcpServers: UnaryMethod;
  getMcpServer: UnaryMethod;
  setMcpServer: UnaryMethod;
  deleteMcpServer: UnaryMethod;
  admitMcpTool: UnaryMethod;
  admitPluginTool: UnaryMethod;
  appendCompaction: UnaryMethod;
  enterPlan: UnaryMethod;
  submitPlan: UnaryMethod;
  getPendingPlans: UnaryMethod;
  resolvePlan: UnaryMethod;
  claimPlanExecution: UnaryMethod;
  finishPlanExecution: UnaryMethod;
  listQueuedPlanExecutions: UnaryMethod;
  abortPlan: UnaryMethod;
  listScheduledTasks: UnaryMethod;
  createScheduledTask: UnaryMethod;
  updateScheduledTask: UnaryMethod;
  deleteScheduledTask: UnaryMethod;
  runScheduledTask: UnaryMethod;
  getDueScheduledTasks: UnaryMethod;
  finishScheduledTaskRun: UnaryMethod;
  listScheduledTaskRuns: UnaryMethod;
  configSyncGetState: UnaryMethod;
  configSyncTest: UnaryMethod;
  configSyncConfigure: UnaryMethod;
  configSyncSyncNow: UnaryMethod;
  configSyncPause: UnaryMethod;
  configSyncUnlock: UnaryMethod;
  configSyncApprove: UnaryMethod;
  configSyncReject: UnaryMethod;
  configSyncMapProject: UnaryMethod;
  configSyncListHistory: UnaryMethod;
  configSyncRestore: UnaryMethod;
  configSyncChangePassword: UnaryMethod;
  configSyncDisconnect: UnaryMethod;
  executeDesktopRpc: UnaryMethod;
  subscribeEvents(request: Request, metadata: grpc.Metadata): grpc.ClientReadableStream<HostEvent>;
  subscribeNotifications(request: Request, metadata: grpc.Metadata): grpc.ClientReadableStream<HostTransportNotification>;
};

function resolveProtoPath(explicit?: string): string {
  const moduleDirectory = typeof import.meta.url === "string"
    ? getModuleDirectory(import.meta.url)
    : "";
  const candidates = [
    explicit,
    process.env.PI_DESKTOP_HOST_PROTO,
    process.resourcesPath ? join(process.resourcesPath, "host-protocol", PROTO_RELATIVE_PATH) : undefined,
    join(moduleDirectory, "../../../../packages/host-protocol/proto", PROTO_RELATIVE_PATH),
    join(moduleDirectory, "../../../../../packages/host-protocol/proto", PROTO_RELATIVE_PATH),
  ];
  const path = candidates.find(
    (candidate): candidate is string => typeof candidate === "string" && existsSync(candidate),
  );
  if (!path) throw new Error(`Python Host protocol file not found: ${PROTO_RELATIVE_PATH}`);
  return path;
}

function targetFor(socketPath: string): string {
  if (process.platform === "win32") throw new Error("The local Python Host supports macOS and Linux only");
  return `unix://${socketPath}`;
}

function deadline(timeoutMs: number): Date {
  return new Date(Date.now() + timeoutMs);
}

export class PythonHostClient {
  private readonly client: HostStub;
  private readonly connectTimeoutMs: number;
  private readonly callTimeoutMs: number;
  private readonly metadata = new grpc.Metadata();
  private readonly streams = new Set<grpc.ClientReadableStream<HostEvent | HostTransportNotification>>();
  private connected = false;

  constructor(options: PythonHostClientOptions) {
    if (!/^[0-9a-f]{64}$/.test(options.authToken)) {
      throw new Error("Python Host requires a per-process bootstrap token");
    }
    this.metadata.set("x-pi-host-token", options.authToken);
    const packageDefinition = protoLoader.loadSync(resolveProtoPath(options.protoPath), {
      keepCase: false,
      longs: Number,
      enums: String,
      defaults: true,
      oneofs: true,
    });
    const loaded = grpc.loadPackageDefinition(packageDefinition) as unknown as {
      agent_host: { v1: { HostControl: grpc.ServiceClientConstructor } };
    };
    this.client = new loaded.agent_host.v1.HostControl(
      targetFor(options.socketPath),
      grpc.credentials.createInsecure(),
    ) as unknown as HostStub;
    this.connectTimeoutMs = options.connectTimeoutMs ?? 5_000;
    this.callTimeoutMs = options.callTimeoutMs ?? 60_000;
  }

  async connect(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      this.client.waitForReady(deadline(this.connectTimeoutMs), (error) => {
        if (error) reject(error);
        else resolve();
      });
    });
    this.connected = true;
  }

  isAvailable(): boolean {
    return this.connected;
  }

  health(): Promise<HostHealth> {
    return this.call<HostHealth>("health", {});
  }

  async getSettings(): Promise<Record<string, unknown>> {
    const result = await this.call<{ settingsJson: string }>("getSettings", {});
    return JSON.parse(result.settingsJson) as Record<string, unknown>;
  }

  async setSettings(settings: Record<string, unknown>): Promise<Record<string, unknown>> {
    const result = await this.call<{ settingsJson: string }>("setSettings", {
      settingsJson: JSON.stringify(settings),
    });
    return JSON.parse(result.settingsJson) as Record<string, unknown>;
  }

  async getState(namespace: string, key: string): Promise<unknown | undefined> {
    const result = await this.call<{ found: boolean; valueJson: string }>("getState", {
      namespace,
      key,
    });
    return result.found ? JSON.parse(result.valueJson) : undefined;
  }

  async updateState(
    namespace: string,
    key: string,
    value: unknown,
    mergeObject = false,
  ): Promise<unknown> {
    const result = await this.call<{ valueJson: string }>("updateState", {
      namespace,
      key,
      valueJson: JSON.stringify(value),
      mergeObject,
    });
    return JSON.parse(result.valueJson);
  }

  deleteState(namespace: string, key: string): Promise<{ deleted: boolean }> {
    return this.call("deleteState", { namespace, key });
  }

  handshake(principal: string, clientName = "pi-desktop", clientVersion = "0.21.0"): Promise<HostHandshake> {
    return this.call("handshake", {
      protocolVersion: PROTOCOL_VERSION,
      principal,
      clientName,
      clientVersion,
    });
  }

  createSession(projectRoot: string, title: string, idempotencyKey?: string, isolated = false): Promise<HostSession> {
    return this.call("createSession", { projectRoot, title, idempotencyKey, isolated });
  }

  async getSession(sessionId: string, window?: HostSessionReadWindow): Promise<HostSession> {
    for (const field of ["messageBefore", "messageLimit", "contentLimit"] as const) {
      const value = window?.[field];
      const min = field === "messageBefore" ? 0 : 1;
      if (value !== undefined && (!Number.isInteger(value) || value < min || value > 0xffff_ffff)) {
        throw Object.assign(new RangeError(`${field} must be an integer between ${min} and 4294967295`), {
          errorCode: ErrorCodes.INVALID_ARGUMENT,
        });
      }
    }
    return this.call("getSession", { sessionId, window });
  }

  getRuntimeSessionHistory(sessionId: string, turnId: string, userMessageId: string): Promise<HostSession> {
    return this.call("getSession", { sessionId, runtimeHistoryTurnId: turnId, runtimeHistoryUserMessageId: userMessageId });
  }

  getSessionMetadata(sessionId: string): Promise<HostSession> {
    return this.call("getSession", { sessionId, metadataOnly: true });
  }

  listSessions(options?: { includeArchived?: boolean; includeDeleted?: boolean; projectRoot?: string }): Promise<{ sessions: HostSession[] }> {
    return this.call("listSessions", options ?? {});
  }

  renameSession(sessionId: string, title: string, idempotencyKey?: string): Promise<HostSession> {
    return this.call("renameSession", { sessionId, title, idempotencyKey });
  }

  archiveSession(sessionId: string, idempotencyKey?: string): Promise<HostSession> {
    return this.call("archiveSession", { sessionId, idempotencyKey });
  }

  restoreSession(sessionId: string, idempotencyKey?: string): Promise<HostSession> {
    return this.call("restoreSession", { sessionId, idempotencyKey });
  }

  deleteSession(sessionId: string, mode: "trash" | "permanent" = "trash", idempotencyKey?: string): Promise<{ ok: boolean; sessionId: string; mode: string }> {
    return this.call("deleteSession", { sessionId, mode, idempotencyKey });
  }

  moveSessionProject(sessionId: string, projectRoot: string, idempotencyKey?: string): Promise<HostSession> {
    return this.call("moveSessionProject", { sessionId, projectRoot, idempotencyKey });
  }

  searchSessions(query: string, offset = 0, limit = 30, includeArchived = true): Promise<HostSearchSessionsResponse> {
    return this.call("searchSessions", { query, offset, limit, includeArchived });
  }

  async appendCompaction(sessionId: string, compaction: Record<string, unknown>, idempotencyKey?: string): Promise<Record<string, unknown>> {
    const res = await this.call<{ compactionJson: string }>("appendCompaction", {
      sessionId,
      compactionJson: JSON.stringify(compaction),
      idempotencyKey,
    });
    return JSON.parse(res.compactionJson) as Record<string, unknown>;
  }

  grantCapability(
    sessionId: string,
    projectRoot: string,
    idempotencyKey?: string,
    capability: "read" | "write" | "edit" | "shell" | "provider.secret" | "credentials.provider" | "network.outbound" | "credentials.user" | "credentials.mcp" | "browser.open" | "browser.inspect" | "browser.control" | "mcp.call" | "mcp" | string = "read",
    capabilityClass?: string,
  ): Promise<HostCapabilityGrant> {
    const defaultClass =
      capability === "provider.secret" ||
      capability === "credentials.provider" ||
      capability === "network.outbound" ||
      capability === "credentials.user" ||
      capability === "credentials.mcp" ||
      capability.startsWith("browser.") ||
      capability === "mcp.call" ||
      capability === "mcp" ||
      capability.startsWith("mcp.") ||
      capability === "plugin.call" ||
      capability === "plugin" ||
      capability.startsWith("plugin.") ||
      capability === "credentials.plugin"
        ? (capability.startsWith("mcp.") || capability === "mcp" ? "mcp.call" : (capability.startsWith("plugin.") || capability === "plugin" ? "plugin.call" : capability))
        : `workspace.${capability}`;
    return this.call("grantCapability", {
      sessionId,
      projectRoot,
      capability,
      capabilityClass: capabilityClass || defaultClass,
      idempotencyKey,
    });
  }

  revokeCapability(sessionId: string, projectRoot: string, grantId: string): Promise<HostCapabilityGrant> {
    return this.call("revokeCapability", { sessionId, projectRoot, grantId });
  }

  beginTurn(
    sessionId: string,
    runtimeGeneration: number,
    owner = "electron-main",
    taskId = "",
    idempotencyKey?: string,
    prompt?: { userMessage: UiMessage; sessionMessageId?: string },
  ): Promise<HostTurnAdmission> {
    return this.call("beginTurn", {
      sessionId, runtimeGeneration, owner, taskId, idempotencyKey,
      userMessageJson: prompt && JSON.stringify(prompt.userMessage),
      sessionMessageId: prompt?.sessionMessageId,
    });
  }

  enqueueTurn(
    sessionId: string,
    runtimeGeneration: number,
    owner = "electron-main",
    taskId = "",
    idempotencyKey?: string,
  ): Promise<HostTurnAdmission> {
    return this.call("enqueueTurn", { sessionId, runtimeGeneration, owner, taskId, idempotencyKey });
  }

  startNextTurn(input: {
    sessionId: string;
    runtimeGeneration: number;
    owner?: string;
    turnId?: string;
    idempotencyKey?: string;
  }): Promise<HostTurnAdmission> {
    return this.call("startNextTurn", {
      sessionId: input.sessionId,
      runtimeGeneration: input.runtimeGeneration,
      owner: input.owner ?? "electron-main",
      turnId: input.turnId ?? "",
      idempotencyKey: input.idempotencyKey,
    });
  }

  cancelTurn(input: {
    turnId: string;
    sessionId: string;
    runtimeGeneration: number;
    owner?: string;
    leaseToken?: string;
    idempotencyKey?: string;
  }): Promise<HostTurnCancellation> {
    return this.call("cancelTurn", {
      turnId: input.turnId,
      sessionId: input.sessionId,
      runtimeGeneration: input.runtimeGeneration,
      owner: input.owner ?? "electron-main",
      leaseToken: input.leaseToken ?? "",
      idempotencyKey: input.idempotencyKey,
    });
  }

  renewTurnLease(input: {
    turnId: string;
    sessionId: string;
    taskId?: string;
    runtimeGeneration: number;
    owner: string;
    leaseToken: string;
  }): Promise<HostTurnAdmission> {
    return this.call("renewTurnLease", {
      ...input,
      taskId: input.taskId ?? "",
    });
  }

  reconnectTurn(input: {
    turnId: string;
    sessionId: string;
    taskId?: string;
    runtimeGeneration: number;
    owner: string;
    leaseToken: string;
  }): Promise<HostTurnAdmission> {
    return this.call("reconnectTurn", {
      ...input,
      taskId: input.taskId ?? "",
    });
  }

  commitTurnResult(input: {
    turnId: string;
    sessionId: string;
    taskId?: string;
    runtimeGeneration: number;
    owner: string;
    leaseToken: string;
    status: string;
    messages: unknown[];
    usage?: unknown;
    notification?: unknown;
    errorCode?: string;
  }): Promise<HostTurnResult> {
    return this.call("commitTurnResult", {
      turnId: input.turnId,
      sessionId: input.sessionId,
      taskId: input.taskId ?? "",
      runtimeGeneration: input.runtimeGeneration,
      owner: input.owner,
      leaseToken: input.leaseToken,
      status: input.status,
      messagesJson: input.messages.map((message) => JSON.stringify(message)),
      usageJson: input.usage === undefined ? undefined : JSON.stringify(input.usage),
      notificationJson: input.notification === undefined ? undefined : JSON.stringify(input.notification),
      errorCode: input.errorCode,
    });
  }

  getTurn(turnId: string): Promise<HostTurnResult> {
    return this.call("getTurn", { turnId });
  }

  appendMessage(input: { sessionId: string; turnId?: string; message: unknown }): Promise<{ ok: boolean; duplicate: boolean }> {
    return this.call("appendMessage", {
      sessionId: input.sessionId,
      turnId: input.turnId ?? "",
      messageJson: JSON.stringify(input.message),
    });
  }

  recordUsage(input: { sessionId: string; turnId: string; usage: unknown }): Promise<{ ok: boolean }> {
    return this.call("recordUsage", {
      sessionId: input.sessionId,
      turnId: input.turnId,
      usageJson: JSON.stringify(input.usage),
    });
  }

  saveInflightMessage(input: { sessionId: string; turnId?: string; message: unknown }): Promise<{ ok: boolean; saved: boolean }> {
    return this.call("saveInflightMessage", {
      sessionId: input.sessionId,
      turnId: input.turnId ?? "",
      messageJson: JSON.stringify(input.message),
    });
  }

  recoverInflightMessages(): Promise<{ ok: boolean; count: number }> {
    return this.call("recoverInflightMessages", {});
  }

  queuePush(input: Omit<HostQueueEntry, "createdAt" | "position" | "priority"> & { id?: string }): Promise<HostQueueEntry> {
    return this.call("queuePush", {
      id: input.id,
      sessionId: input.sessionId,
      principal: input.principal,
      idempotencyKey: input.idempotencyKey,
      inputHash: input.inputHash,
      content: input.content,
      attachmentsJson: input.attachments === undefined ? undefined : JSON.stringify(input.attachments),
      sessionMessageId: input.sessionMessageId,
      userMessageId: input.userMessageId,
      voiceOriginJson: input.voiceOrigin === undefined ? undefined : JSON.stringify(input.voiceOrigin),
      permissionMode: input.permissionMode,
    });
  }

  async queueList(sessionId?: string): Promise<{ entries: HostQueueEntry[] }> {
    const result = await this.call<{ entries: Array<Record<string, unknown>> }>("queueList", { sessionId });
    return { entries: result.entries.map((entry) => ({
      id: String(entry.id), sessionId: String(entry.sessionId), principal: String(entry.principal),
      idempotencyKey: entry.idempotencyKey ? String(entry.idempotencyKey) : undefined,
      inputHash: String(entry.inputHash), content: String(entry.content),
      attachments: entry.attachmentsJson ? JSON.parse(String(entry.attachmentsJson)) : undefined,
      sessionMessageId: entry.sessionMessageId ? String(entry.sessionMessageId) : undefined,
      userMessageId: entry.userMessageId ? String(entry.userMessageId) : undefined,
      voiceOrigin: entry.voiceOriginJson ? JSON.parse(String(entry.voiceOriginJson)) : undefined,
      permissionMode: String(entry.permissionMode), position: Number(entry.position),
      priority: Number(entry.priority) || undefined, createdAt: String(entry.createdAt),
    })) };
  }

  queueRemove(id: string): Promise<{ removed: boolean }> {
    return this.call("queueRemove", { id });
  }

  queuePrioritize(id: string): Promise<HostQueueEntry> {
    return this.call("queuePrioritize", { id });
  }

  queueReorder(id: string, direction: "up" | "down"): Promise<{ moved: boolean }> {
    return this.call("queueReorder", { id, direction });
  }

  async listNotifications(input: { unreadOnly?: boolean; limit?: number } = {}): Promise<{ notifications: HostNotification[]; unreadCount: number }> {
    const result = await this.call<{ notifications: Array<Record<string, unknown>>; unreadCount: number }>("listNotifications", input);
    return {
      unreadCount: result.unreadCount,
      notifications: result.notifications.map((item) => ({
        id: String(item.id), kind: String(item.kind), sessionId: String(item.sessionId),
        sessionTitle: String(item.sessionTitle), turnId: String(item.turnId),
        errorCode: item.errorCode ? String(item.errorCode) : undefined,
        createdAt: String(item.createdAt), readAt: item.readAt ? String(item.readAt) : null,
      })),
    };
  }

  markNotificationRead(id: string): Promise<{ ok: boolean }> {
    return this.call("markNotificationRead", { id });
  }

  markAllNotificationsRead(): Promise<{ ok: boolean }> {
    return this.call("markAllNotificationsRead", {});
  }

  clearNotifications(): Promise<{ ok: boolean }> {
    return this.call("clearNotifications", {});
  }

  beginTask(parent: HostTurnAdmission, taskId: string, parentToolCallId: string): Promise<HostExecutionTask> {
    return this.call("beginTask", { ...parent, taskId, parentToolCallId });
  }

  renewTaskLease(task: HostExecutionTask): Promise<HostExecutionTask> {
    return this.call("renewTaskLease", task);
  }

  commitTaskResult(task: HostExecutionTask, status: string, report: string, errorCode = ""): Promise<HostExecutionTask> {
    return this.call("commitTaskResult", { lease: task, status, report, errorCode });
  }

  getTask(sessionId: string, taskId: string): Promise<HostExecutionTask> {
    return this.call("getTask", { sessionId, taskId });
  }

  executeRead(
    sessionId: string,
    toolCallId: string,
    path: string,
    idempotencyKey: string,
    lease?: Pick<HostTurnAdmission, "turnId" | "taskId" | "runtimeGeneration" | "owner" | "leaseToken">,
    maxBytes?: number,
    signal?: AbortSignal,
  ): Promise<HostToolResult> {
    return this.call("executeTool", {
      sessionId,
      toolCallId,
      toolName: "Read",
      argsJson: JSON.stringify({ path, ...(maxBytes === undefined ? {} : { maxBytes }) }),
      idempotencyKey,
      ...(lease ? {
        turnId: lease.turnId,
        taskId: lease.taskId,
        runtimeGeneration: lease.runtimeGeneration,
        owner: lease.owner,
        leaseToken: lease.leaseToken,
        principal: "agent-runtime",
      } : {}),
    }, signal, 0);
  }

  readArtifact(input: ToolArtifactReadInput, signal?: AbortSignal): Promise<{
    artifact: ToolArtifactMetadata; offset: number; data: Uint8Array; eof: boolean;
  }> {
    return this.call("readArtifact", input, signal);
  }

  executeWrite(
    sessionId: string, toolCallId: string, path: string, content: string, idempotencyKey: string,
    lease: Pick<HostTurnAdmission, "turnId" | "taskId" | "runtimeGeneration" | "owner" | "leaseToken">,
  ): Promise<HostToolResult> {
    // Once dispatched, wait for the mutation outcome even if the Runtime stops.
    return this.call("executeTool", {
      sessionId, toolCallId, toolName: "Write", argsJson: JSON.stringify({ path, content }),
      idempotencyKey, ...lease, principal: "agent-runtime",
    }, undefined, 0);
  }

  executeEdit(
    sessionId: string, toolCallId: string, args: { path: string; tag?: string; ops?: string; old_string?: string; new_string?: string },
    idempotencyKey: string,
    lease: Pick<HostTurnAdmission, "turnId" | "taskId" | "runtimeGeneration" | "owner" | "leaseToken">,
  ): Promise<HostToolResult> {
    return this.call("executeTool", {
      sessionId, toolCallId, toolName: "Edit", argsJson: JSON.stringify(args),
      idempotencyKey, ...lease, principal: "agent-runtime",
    }, undefined, 0);
  }

  executeGlob(
    sessionId: string, toolCallId: string, args: Record<string, unknown>, idempotencyKey: string,
    lease: Pick<HostTurnAdmission, "turnId" | "taskId" | "runtimeGeneration" | "owner" | "leaseToken">,
    signal?: AbortSignal,
  ): Promise<HostToolResult> {
    return this.call("executeTool", {
      sessionId, toolCallId, toolName: "Glob", argsJson: JSON.stringify(args),
      idempotencyKey, ...lease, principal: "agent-runtime",
    }, signal, 0);
  }

  executeGrep(
    sessionId: string, toolCallId: string, args: Record<string, unknown>, idempotencyKey: string,
    lease: Pick<HostTurnAdmission, "turnId" | "taskId" | "runtimeGeneration" | "owner" | "leaseToken">,
    signal?: AbortSignal,
  ): Promise<HostToolResult> {
    return this.call("executeTool", {
      sessionId, toolCallId, toolName: "Grep", argsJson: JSON.stringify(args),
      idempotencyKey, ...lease, principal: "agent-runtime",
    }, signal, 0);
  }

  executeBash(
    sessionId: string, toolCallId: string, args: Record<string, unknown>, idempotencyKey: string,
    lease: Pick<HostTurnAdmission, "turnId" | "taskId" | "runtimeGeneration" | "owner" | "leaseToken">,
    signal?: AbortSignal,
  ): Promise<HostToolResult> {
    return this.call("executeTool", {
      sessionId, toolCallId, toolName: "Bash", argsJson: JSON.stringify(args),
      idempotencyKey, ...lease, principal: "agent-runtime",
    }, signal, 0);
  }

  getSnapshot(sessionId: string, lastSeenRevision = 0, snapshotRevision = 0): Promise<HostSnapshot> {
    return this.call("getSnapshot", { sessionId, lastSeenRevision, snapshotRevision });
  }

  listProjectGroups(): Promise<{ groups: HostProjectGroup[] }> {
    return this.call("listProjectGroups", {});
  }

  createProjectGroup(name: string, folders: string[]): Promise<{ group: HostProjectGroup }> {
    return this.call("createProjectGroup", { name, folders });
  }

  updateProjectGroup(
    groupId: string,
    name: string,
    folders: string[],
    primary?: string,
  ): Promise<{ group: HostProjectGroup }> {
    return this.call("updateProjectGroup", {
      groupId,
      name,
      folders,
      ...(primary ? { primary } : {}),
    });
  }

  renameProjectGroup(groupId: string, name: string): Promise<{ group: HostProjectGroup }> {
    return this.call("renameProjectGroup", { groupId, name });
  }

  async getProjectGroupMemory(groupId: string): Promise<{ memory: HostProjectMemory }> {
    const response = await this.call<{ memoryJson: string }>("getProjectGroupMemory", { groupId });
    return { memory: JSON.parse(response.memoryJson) as HostProjectMemory };
  }

  async setProjectGroupMemory(
    groupId: string,
    entries: HostProjectMemory["entries"],
  ): Promise<{ memory: HostProjectMemory }> {
    const response = await this.call<{ memoryJson: string }>("setProjectGroupMemory", {
      groupId,
      entriesJson: JSON.stringify(entries),
    });
    return { memory: JSON.parse(response.memoryJson) as HostProjectMemory };
  }

  getProjectGroupInstructions(groupId: string): Promise<{ content: string }> {
    return this.call("getProjectGroupInstructions", { groupId });
  }

  setProjectGroupInstructions(groupId: string, content: string): Promise<{ content: string }> {
    return this.call("setProjectGroupInstructions", { groupId, content });
  }

  async getProjectGroupContext(path: string): Promise<{ context: HostProjectGroupContext | null }> {
    const response = await this.call<{
      found: boolean;
      context?: {
        groupId: string;
        roots: HostProjectGroupRoot[];
        instructions: string;
        memoryJson: string;
      };
    }>("getProjectGroupContext", { path });
    return {
      context: response.found && response.context
        ? {
            groupId: response.context.groupId,
            roots: response.context.roots,
            instructions: response.context.instructions,
            memory: JSON.parse(response.context.memoryJson) as HostProjectMemory,
          }
        : null,
    };
  }

  async syncProjectGroupSessionRoots(sessionRoots: string[]): Promise<void> {
    await this.call("replaceProjectGroupSessionRoots", { sessionRoots });
  }

  listProviders(includeDisabled = false): Promise<{ providers: HostProviderRecord[] }> {
    return this.call("listProviders", { includeDisabled });
  }

  getProvider(id: string): Promise<{ provider?: HostProviderRecord; found: boolean }> {
    return this.call("getProvider", { id });
  }

  createProvider(input: HostCreateProviderInput): Promise<{ provider: HostProviderRecord; found: boolean }> {
    return this.call("createProvider", { enabled: true, ...input });
  }

  updateProvider(input: HostUpdateProviderInput): Promise<{ provider: HostProviderRecord; found: boolean }> {
    return this.call("updateProvider", input);
  }

  deleteProvider(id: string): Promise<{ ok: boolean }> {
    return this.call("deleteProvider", { id });
  }

  setProviderSecret(id: string, secretValue: string): Promise<{ provider: HostProviderRecord; found: boolean }> {
    return this.call("setProviderSecret", { id, secretValue });
  }

  resolveProviderSecret(input: HostResolveProviderSecretRequest): Promise<HostResolveProviderSecretResponse> {
    return this.call("resolveProviderSecret", input);
  }

  reorderProviders(input: { id: string; targetId: string; placement: "before" | "after" }): Promise<{ moved: boolean }> {
    return this.call("reorderProviders", input);
  }

  async listProviderModels(providerId?: string): Promise<{ models: unknown[] }> {
    const result = await this.call<{ modelsJson: string }>("listProviderModels", { providerId });
    return { models: JSON.parse(result.modelsJson) as unknown[] };
  }

  async cacheProviderModels(providerId: string, models: unknown[], complete: boolean): Promise<{ models: unknown[]; cached: number }> {
    const result = await this.call<{ modelsJson: string; cached: number }>("cacheProviderModels", {
      providerId, modelsJson: JSON.stringify(models), complete,
    });
    return { models: JSON.parse(result.modelsJson) as unknown[], cached: result.cached };
  }

  setSecret(secretRef: string, value: string): Promise<{ ok: boolean; has: boolean }> {
    return this.call("setSecret", { secretRef, value });
  }

  deleteSecret(secretRef: string): Promise<{ ok: boolean; has: boolean }> {
    return this.call("deleteSecret", { secretRef });
  }

  hasSecret(secretRef: string): Promise<{ has: boolean }> {
    return this.call("hasSecret", { secretRef });
  }

  getSecret(secretRef: string): Promise<{ value: string; has: boolean }> {
    return this.call("getSecret", { secretRef });
  }

  setCredential(
    credentialId: string,
    credentialType: "user" | "mcp",
    purpose: string,
    secretValue: string,
    description = "",
  ): Promise<{ credential: HostCredentialRecord; found: boolean }> {
    return this.call("setCredential", { credentialId, credentialType, purpose, secretValue, description });
  }

  getCredential(credentialId: string): Promise<{ credential?: HostCredentialRecord; found: boolean }> {
    return this.call("getCredential", { credentialId });
  }

  deleteCredential(credentialId: string): Promise<{ ok: boolean }> {
    return this.call("deleteCredential", { credentialId });
  }

  listCredentials(credentialType = ""): Promise<{ credentials: HostCredentialRecord[] }> {
    return this.call("listCredentials", { credentialType });
  }

  resolveCredential(input: HostResolveCredentialRequest): Promise<HostResolveCredentialResponse> {
    return this.call("resolveCredential", input);
  }

  executeNetworkRequest(input: HostNetworkRequest, signal?: AbortSignal): Promise<HostNetworkResponse> {
    return this.call("executeNetworkRequest", input, signal);
  }

  admitBrowserAction(input: BrowserActionInput, signal?: AbortSignal): Promise<BrowserActionAdmission> {
    return this.call("admitBrowserAction", {
      sessionId: input.sessionId,
      action: input.action,
      url: input.url ?? "",
      path: input.path ?? "",
      turnId: input.turnId ?? "",
      runtimeGeneration: input.runtimeGeneration ?? 0,
      owner: input.owner ?? "",
      leaseToken: input.leaseToken ?? "",
      principal: input.principal ?? "",
      idempotencyKey: input.idempotencyKey ?? "",
      toolCallId: input.toolCallId ?? "",
      targetDetailsJson: input.targetDetailsJson ?? "",
    }, signal);
  }

  recordArtifact(sessionId: string, toolCallId: string, data: Buffer | Uint8Array, mediaType?: string, signal?: AbortSignal): Promise<ToolArtifactMetadata> {
    return this.call("recordArtifact", {
      sessionId,
      toolCallId,
      data,
      mediaType: mediaType || "image/png",
    }, signal);
  }

  listMcpServers(input: { projectPath?: string; includeDisabled?: boolean } = {}, signal?: AbortSignal): Promise<{ servers: McpServerRecordProto[] }> {
    return this.call("listMcpServers", {
      projectPath: input.projectPath ?? "",
      includeDisabled: input.includeDisabled ?? false,
    }, signal);
  }

  getMcpServer(id: string, signal?: AbortSignal): Promise<{ server?: McpServerRecordProto; found: boolean }> {
    return this.call("getMcpServer", { id }, signal);
  }

  setMcpServer(server: Partial<McpServerRecordProto> & { id: string; label: string; transport: string }, signal?: AbortSignal): Promise<{ server?: McpServerRecordProto; found: boolean }> {
    return this.call("setMcpServer", {
      server: {
        id: server.id,
        label: server.label,
        transport: server.transport,
        command: server.command ?? "",
        args: server.args ?? [],
        env: server.env ?? {},
        url: server.url ?? "",
        headers: server.headers ?? {},
        timeoutSeconds: server.timeoutSeconds ?? 0,
        enabled: server.enabled !== false,
        scopeJson: server.scopeJson ?? "{}",
        description: server.description ?? "",
        level: server.level ?? "global",
        projectPath: server.projectPath ?? "",
      },
    }, signal);
  }

  deleteMcpServer(id: string, signal?: AbortSignal): Promise<{ ok: boolean }> {
    return this.call("deleteMcpServer", { id }, signal);
  }

  admitMcpTool(input: AdmitMcpToolInput, signal?: AbortSignal): Promise<AdmitMcpToolResponse> {
    return this.call("admitMcpTool", {
      sessionId: input.sessionId,
      serverId: input.serverId,
      toolName: input.toolName,
      argumentsJson: input.argumentsJson ?? "",
      turnId: input.turnId ?? "",
      runtimeGeneration: input.runtimeGeneration ?? 0,
      owner: input.owner ?? "",
      leaseToken: input.leaseToken ?? "",
      principal: input.principal ?? "",
      idempotencyKey: input.idempotencyKey ?? "",
      toolCallId: input.toolCallId ?? "",
    }, signal);
  }


  admitPluginTool(input: AdmitPluginToolInput, signal?: AbortSignal): Promise<AdmitPluginToolResponse> {
    return this.call("admitPluginTool", {
      sessionId: input.sessionId,
      pluginId: input.pluginId,
      toolName: input.toolName,
      argumentsJson: input.argumentsJson ?? "",
      turnId: input.turnId ?? "",
      runtimeGeneration: input.runtimeGeneration ?? 0,
      owner: input.owner ?? "",
      leaseToken: input.leaseToken ?? "",
      principal: input.principal ?? "",
      idempotencyKey: input.idempotencyKey ?? "",
      toolCallId: input.toolCallId ?? "",
    }, signal);
  }


  enterPlan(input: { sessionId: string; turnId: string; toolCallId: string; kind?: string }): Promise<{ ok: boolean; state: string; kind: string }> {
    return this.call("enterPlan", {
      sessionId: input.sessionId,
      turnId: input.turnId,
      toolCallId: input.toolCallId,
      kind: input.kind || "plan",
    });
  }

  submitPlan(input: {
    sessionId: string;
    turnId: string;
    toolCallId: string;
    kind?: string;
    title: string;
    markdown: string;
    question?: string;
  }): Promise<{ status: string; proposal: PlanProposal }> {
    return this.call("submitPlan", {
      sessionId: input.sessionId,
      turnId: input.turnId,
      toolCallId: input.toolCallId,
      kind: input.kind || "plan",
      title: input.title,
      markdown: input.markdown,
      question: input.question || "",
    });
  }

  getPendingPlans(sessionId: string): Promise<PlansPendingResult> {
    return this.call("getPendingPlans", { sessionId });
  }

  resolvePlan(input: PlanResolveRequest): Promise<PlanResolutionResult> {
    return this.call("resolvePlan", {
      proposalId: input.proposalId,
      sessionId: input.sessionId,
      turnId: input.turnId,
      toolCallId: input.toolCallId,
      action: input.action,
      version: input.version,
      targetPermissionMode: input.targetPermissionMode,
    });
  }

  claimPlanExecution(executionId: string): Promise<{ execution: PlanExecution }> {
    return this.call("claimPlanExecution", { executionId });
  }

  finishPlanExecution(
    executionId: string,
    status: PlanExecutionFinishStatus,
    errorCode?: string,
  ): Promise<{ execution: PlanExecution }> {
    return this.call("finishPlanExecution", {
      executionId,
      status,
      errorCode,
    });
  }

  listQueuedPlanExecutions(sessionId?: string): Promise<{ executions: PlanExecution[] }> {
    return this.call("listQueuedPlanExecutions", { sessionId: sessionId ?? "" });
  }

  abortPlan(sessionId: string): Promise<{ ok: boolean; changed: boolean; kind: string }> {
    return this.call("abortPlan", { sessionId });
  }

  
  listScheduledTasks(): Promise<{ tasks: ScheduledTask[] }> {
    return this.call("listScheduledTasks", {});
  }

  createScheduledTask(input: {
    id?: string;
    title?: string;
    prompt: string;
    cadence?: string;
    schedule?: ScheduledTaskSchedule | null;
    enabled?: boolean;
    workspacePath?: string;
    permissionMode?: string;
    providerId?: string;
    modelId?: string;
    thinkingLevel?: string;
    sessionMode?: string;
    mode?: string;
    nowMs?: number;
  }): Promise<{ task: ScheduledTask }> {
    const schedule = input.schedule
      ? {
          hour: input.schedule.hour,
          minute: input.schedule.minute,
          weekday: input.schedule.weekday,
          weekdays: input.schedule.weekdays ?? [],
          intervalMinutes: input.schedule.intervalMinutes,
        }
      : undefined;
    return this.call("createScheduledTask", {
      id: input.id,
      title: input.title ?? "",
      prompt: input.prompt,
      cadence: input.cadence ?? "manual",
      schedule,
      enabled: input.enabled,
      workspacePath: input.workspacePath,
      permissionMode: input.permissionMode,
      providerId: input.providerId,
      modelId: input.modelId,
      thinkingLevel: input.thinkingLevel,
      sessionMode: input.sessionMode,
      mode: input.mode,
      nowMs: input.nowMs,
    });
  }

  updateScheduledTask(input: {
    id: string;
    title?: string;
    prompt?: string;
    cadence?: string;
    schedule?: ScheduledTaskSchedule | null;
    clearSchedule?: boolean;
    enabled?: boolean;
    workspacePath?: string;
    clearWorkspacePath?: boolean;
    permissionMode?: string;
    clearPermissionMode?: boolean;
    providerId?: string;
    modelId?: string;
    clearProviderModel?: boolean;
    thinkingLevel?: string;
    clearThinkingLevel?: boolean;
    sessionMode?: string;
    mode?: string;
    nowMs?: number;
  }): Promise<{ task: ScheduledTask }> {
    const clearSchedule = input.clearSchedule || input.schedule === null;
    const schedule = input.schedule
      ? {
          hour: input.schedule.hour,
          minute: input.schedule.minute,
          weekday: input.schedule.weekday,
          weekdays: input.schedule.weekdays ?? [],
          intervalMinutes: input.schedule.intervalMinutes,
        }
      : undefined;
    return this.call("updateScheduledTask", {
      id: input.id,
      title: input.title,
      prompt: input.prompt,
      cadence: input.cadence,
      schedule,
      clearSchedule,
      enabled: input.enabled,
      workspacePath: input.workspacePath,
      clearWorkspacePath: input.clearWorkspacePath,
      permissionMode: input.permissionMode,
      clearPermissionMode: input.clearPermissionMode,
      providerId: input.providerId,
      modelId: input.modelId,
      clearProviderModel: input.clearProviderModel,
      thinkingLevel: input.thinkingLevel,
      clearThinkingLevel: input.clearThinkingLevel,
      sessionMode: input.sessionMode,
      mode: input.mode,
      nowMs: input.nowMs,
    });
  }

  deleteScheduledTask(id: string): Promise<{ ok: boolean }> {
    return this.call("deleteScheduledTask", { id });
  }

  runScheduledTask(
    id: string,
    automatic = false,
    nowMs?: number,
  ): Promise<{ sessionId: string; prompt: string; runId: string; task: ScheduledTask }> {
    return this.call("runScheduledTask", { id, automatic, nowMs });
  }

  getDueScheduledTasks(nowMs?: number): Promise<{ ids: string[] }> {
    return this.call("getDueScheduledTasks", { nowMs });
  }

  finishScheduledTaskRun(
    runId: string,
    status = "completed",
    errorCode?: string,
  ): Promise<{ ok: boolean }> {
    return this.call("finishScheduledTaskRun", { runId, status, errorCode });
  }

  listScheduledTaskRuns(options?: {
    taskId?: string;
    limit?: number;
    latestPerTask?: boolean;
  }): Promise<{ runs: ScheduledTaskRun[] }> {
    return this.call("listScheduledTaskRuns", {
      taskId: options?.taskId,
      limit: options?.limit,
      latestPerTask: options?.latestPerTask ?? false,
    });
  }

  async configSyncGetState<T = unknown>(): Promise<T> {
    return this.configSyncCall<T>("configSyncGetState");
  }

  async configSyncTest<T = unknown>(params: Record<string, unknown>): Promise<T> {
    return this.configSyncCall<T>("configSyncTest", params);
  }

  async configSyncConfigure<T = unknown>(params: Record<string, unknown>): Promise<T> {
    return this.configSyncCall<T>("configSyncConfigure", params);
  }

  async configSyncSyncNow<T = unknown>(): Promise<T> {
    return this.configSyncCall<T>("configSyncSyncNow");
  }

  async configSyncPause<T = unknown>(params: Record<string, unknown>): Promise<T> {
    return this.configSyncCall<T>("configSyncPause", params);
  }

  async configSyncUnlock<T = unknown>(params: Record<string, unknown>): Promise<T> {
    return this.configSyncCall<T>("configSyncUnlock", params);
  }

  async configSyncApprove<T = unknown>(params: Record<string, unknown>): Promise<T> {
    return this.configSyncCall<T>("configSyncApprove", params);
  }

  async configSyncReject<T = unknown>(params: Record<string, unknown>): Promise<T> {
    return this.configSyncCall<T>("configSyncReject", params);
  }

  async configSyncMapProject<T = unknown>(params: Record<string, unknown>): Promise<T> {
    return this.configSyncCall<T>("configSyncMapProject", params);
  }

  async configSyncListHistory<T = unknown>(): Promise<T> {
    return this.configSyncCall<T>("configSyncListHistory");
  }

  async configSyncRestore<T = unknown>(params: Record<string, unknown>): Promise<T> {
    return this.configSyncCall<T>("configSyncRestore", params);
  }

  async configSyncChangePassword<T = unknown>(params: Record<string, unknown>): Promise<T> {
    return this.configSyncCall<T>("configSyncChangePassword", params);
  }

  async configSyncDisconnect<T = unknown>(): Promise<T> {
    return this.configSyncCall<T>("configSyncDisconnect");
  }

  async executeDesktopRpc<T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    const response = await this.call<{ resultJson: string }>("executeDesktopRpc", {
      method,
      paramsJson: JSON.stringify(params),
    }, undefined, 0);
    return JSON.parse(response.resultJson) as T;
  }

  private async configSyncCall<T>(
    method: keyof Pick<HostStub,
      "configSyncGetState" | "configSyncTest" | "configSyncConfigure" | "configSyncSyncNow" |
      "configSyncPause" | "configSyncUnlock" | "configSyncApprove" | "configSyncReject" |
      "configSyncMapProject" | "configSyncListHistory" | "configSyncRestore" |
      "configSyncChangePassword" | "configSyncDisconnect">,
    params: Record<string, unknown> = {},
  ): Promise<T> {
    const response = await this.call<{ resultJson: string }>(method, {
      paramsJson: JSON.stringify(params),
    }, undefined, 0);
    return JSON.parse(response.resultJson) as T;
  }

  subscribeEvents(sessionId: string, afterRevision = 0): grpc.ClientReadableStream<HostEvent> {
    const stream = this.client.subscribeEvents({ sessionId, afterRevision }, this.metadata);
    this.streams.add(stream);
    stream.once("close", () => this.streams.delete(stream));
    stream.once("error", () => this.streams.delete(stream));
    return stream;
  }

  subscribeNotifications(): grpc.ClientReadableStream<HostTransportNotification> {
    const stream = this.client.subscribeNotifications({}, this.metadata);
    this.streams.add(stream);
    stream.once("close", () => this.streams.delete(stream));
    stream.once("error", () => this.streams.delete(stream));
    return stream;
  }

  close(): void {
    this.connected = false;
    for (const stream of this.streams) stream.cancel();
    this.streams.clear();
    this.client.close();
  }

  private call<T>(method: keyof Pick<HostStub, "health" | "handshake" | "createSession" | "getSession" | "listSessions" | "getSettings" | "setSettings" | "getState" | "updateState" | "deleteState" | "renameSession" | "archiveSession" | "restoreSession" | "deleteSession" | "moveSessionProject" | "searchSessions" | "grantCapability" | "revokeCapability" | "beginTurn" | "renewTurnLease" | "reconnectTurn" | "enqueueTurn" | "startNextTurn" | "cancelTurn" | "commitTurnResult" | "getTurn" | "appendMessage" | "recordUsage" | "saveInflightMessage" | "recoverInflightMessages" | "queuePush" | "queueList" | "queueRemove" | "queuePrioritize" | "queueReorder" | "listNotifications" | "markNotificationRead" | "markAllNotificationsRead" | "clearNotifications" | "beginTask" | "renewTaskLease" | "commitTaskResult" | "getTask" | "executeTool" | "readArtifact" | "getSnapshot" | "listProjectGroups" | "createProjectGroup" | "updateProjectGroup" | "renameProjectGroup" | "getProjectGroupMemory" | "setProjectGroupMemory" | "getProjectGroupInstructions" | "setProjectGroupInstructions" | "getProjectGroupContext" | "replaceProjectGroupSessionRoots" | "listProviders" | "getProvider" | "createProvider" | "updateProvider" | "deleteProvider" | "setProviderSecret" | "resolveProviderSecret" | "reorderProviders" | "listProviderModels" | "cacheProviderModels" | "setSecret" | "deleteSecret" | "hasSecret" | "getSecret" | "setCredential" | "getCredential" | "deleteCredential" | "listCredentials" | "resolveCredential" | "executeNetworkRequest" | "admitBrowserAction" | "recordArtifact" | "listMcpServers" | "getMcpServer" | "setMcpServer" | "deleteMcpServer" | "admitMcpTool" | "admitPluginTool" | "appendCompaction" | "enterPlan" | "submitPlan" | "getPendingPlans" | "resolvePlan" | "claimPlanExecution" | "finishPlanExecution" | "listQueuedPlanExecutions" | "abortPlan" | "listScheduledTasks" | "createScheduledTask" | "updateScheduledTask" | "deleteScheduledTask" | "runScheduledTask" | "getDueScheduledTasks" | "finishScheduledTaskRun" | "listScheduledTaskRuns" | "configSyncGetState" | "configSyncTest" | "configSyncConfigure" | "configSyncSyncNow" | "configSyncPause" | "configSyncUnlock" | "configSyncApprove" | "configSyncReject" | "configSyncMapProject" | "configSyncListHistory" | "configSyncRestore" | "configSyncChangePassword" | "configSyncDisconnect" | "executeDesktopRpc">, request: Request, signal?: AbortSignal, timeoutMs = this.callTimeoutMs): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const options = timeoutMs > 0 ? { deadline: deadline(timeoutMs) } : {};
      const call = this.client[method](request, this.metadata, options, (error, response) => {
        signal?.removeEventListener("abort", abort);
        if (error) {
          const details = (error as any).details;
          const code = (error as any).code;
          const enriched = Object.assign(error, {
            errorCode: code === grpc.status.UNAVAILABLE
              ? ErrorCodes.HOST_UNAVAILABLE
              : details || String(code),
          });
          reject(enriched);
        } else resolve(response as T);
      });
      const abort = () => call.cancel();
      signal?.addEventListener("abort", abort, { once: true });
      if (signal?.aborted) abort();
    });
  }
}
