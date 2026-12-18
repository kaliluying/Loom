import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { isIP } from "node:net";
import { resolve } from "node:path";
import {
  FailedPreconditionError,
  InvalidArgumentError,
  NotFoundError,
  PermissionDeniedError,
} from "./errors.js";
import { parseStoredJsonObject, tryParseJson } from "./json.js";
import {
  isPlainRecord,
  readBooleanField,
  readNumberField,
  readOwnField,
  readStringArrayField,
  readStringField,
} from "./rpc-fields.js";
import type { HostControlModule } from "./rpc-registry.js";
import { ensureActiveSession } from "./sessions.js";
import {
  readNumber,
  readString,
  type DbRow,
  type NodeHostStore,
} from "./store.js";
import { verifyTurnLeaseLocked } from "./turn-leases.js";

const CLOUD_METADATA_HOSTS = new Set([
  "169.254.169.254",
  "metadata.google.internal",
  "metadata",
  "instance-data",
  "100.100.100.200",
  "fd00:ec2::254",
]);

export type ProtoMcpServerRecord = {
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

export type ProtoMcpServerResponse = { server?: ProtoMcpServerRecord; found: boolean };
export type ProtoMcpServersResponse = { servers: ProtoMcpServerRecord[] };
export type ProtoDeleteMcpServerResponse = { ok: boolean };
export type ProtoMcpAdmissionResponse = {
  admitted: boolean;
  sessionId: string;
  serverId: string;
  toolName: string;
  requiredCapability: string;
  serverPrincipal: string;
  admissionId: string;
  eventRevision: number;
  errorCode: string;
};

function isMcpAdmissionResponse(value: unknown): value is ProtoMcpAdmissionResponse {
  return isPlainRecord(value)
    && typeof value.admitted === "boolean"
    && typeof value.sessionId === "string"
    && typeof value.serverId === "string"
    && typeof value.toolName === "string"
    && typeof value.requiredCapability === "string"
    && typeof value.serverPrincipal === "string"
    && typeof value.admissionId === "string"
    && typeof value.eventRevision === "number"
    && typeof value.errorCode === "string";
}

type McpServerInput = {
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
};

function storedArray(raw: unknown): string[] {
  const parsed = typeof raw === "string" ? tryParseJson(raw) : raw;
  return Array.isArray(parsed) ? parsed.filter((value): value is string => typeof value === "string") : [];
}

function storedStringMap(raw: unknown): Record<string, string> {
  const parsed = typeof raw === "string" ? tryParseJson(raw) : raw;
  if (!isPlainRecord(parsed)) return {};
  return Object.fromEntries(
    Object.entries(parsed).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
  );
}

function readStringMapField(value: unknown): Record<string, string> {
  return storedStringMap(value);
}

function rowToProtoMcpServer(row: DbRow): ProtoMcpServerRecord {
  return {
    id: readString(row, "id"),
    label: readString(row, "label"),
    transport: readString(row, "transport"),
    command: readString(row, "command"),
    args: storedArray(row.args_json),
    env: storedStringMap(row.env_json),
    url: readString(row, "url"),
    headers: storedStringMap(row.headers_json),
    timeoutSeconds: readNumber(row, "timeout_seconds"),
    enabled: readNumber(row, "enabled", 1) !== 0,
    scopeJson: readString(row, "scope_json", "{}") || "{}",
    description: readString(row, "description"),
    level: readString(row, "level", "global") || "global",
    projectPath: readString(row, "project_path"),
    createdAtMs: readNumber(row, "created_at_ms"),
    updatedAtMs: readNumber(row, "updated_at_ms"),
  };
}

function capabilityPath(value: string): string {
  const trimmed = value.trim();
  const expanded = trimmed === "~" ? homedir() : trimmed.startsWith("~/") ? `${homedir()}${trimmed.slice(1)}` : trimmed;
  const normalized = resolve(expanded || "/");
  return normalized.length > 1 ? normalized.replace(/[\\/]+$/, "") : normalized;
}

function pathMatches(entry: string, target: string): boolean {
  const source = capabilityPath(entry).toLowerCase();
  const candidate = capabilityPath(target).toLowerCase();
  return candidate === source || candidate.startsWith(`${source}/`);
}

function isCloudMetadataHost(host: string): boolean {
  const normalized = host.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (!normalized || CLOUD_METADATA_HOSTS.has(normalized)) return Boolean(normalized);
  const ipv4Mapped = normalized.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (ipv4Mapped) {
    const high = Number.parseInt(ipv4Mapped[1], 16);
    const low = Number.parseInt(ipv4Mapped[2], 16);
    const mappedIpv4 = `${high >>> 8}.${high & 255}.${low >>> 8}.${low & 255}`;
    if (CLOUD_METADATA_HOSTS.has(mappedIpv4)) return true;
  }
  if (isIP(normalized) === 4 || isIP(normalized) === 6) {
    return CLOUD_METADATA_HOSTS.has(normalized);
  }
  return false;
}

function validateHttpUrl(url: string): void {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new InvalidArgumentError("invalid URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new InvalidArgumentError(`disallowed URL scheme: ${parsed.protocol.slice(0, -1)}`);
  }
  if (!parsed.hostname) throw new InvalidArgumentError("http URL requires host");
  if (parsed.username || parsed.password) {
    throw new InvalidArgumentError("credentials in URL not allowed");
  }
  if (isCloudMetadataHost(parsed.hostname)) {
    throw new PermissionDeniedError("access to cloud metadata host is disallowed");
  }
}

function readScope(scopeJson: string): Record<string, unknown> {
  return parseStoredJsonObject(scopeJson) ?? {};
}

function isMcpServerActive(server: ProtoMcpServerRecord, projectPath: string): boolean {
  if (!server.enabled) return false;
  if (server.level === "project" && server.projectPath) {
    if (!projectPath || !pathMatches(server.projectPath, projectPath)) return false;
  }
  const scope = readScope(server.scopeJson);
  const mode = typeof scope.mode === "string" ? scope.mode : "global";
  if (mode === "global") return true;
  if (mode === "projects") {
    const projects = Array.isArray(scope.projects) ? scope.projects : [];
    return Boolean(projectPath) && projects.some((value) => typeof value === "string" && pathMatches(value, projectPath));
  }
  return true;
}

function normalizeServerInput(value: unknown): McpServerInput {
  if (!isPlainRecord(value)) throw new InvalidArgumentError("MCP server is required");
  return {
    id: readStringField(value, "id").trim(),
    label: readStringField(value, "label").trim(),
    transport: readStringField(value, "transport").trim().toLowerCase(),
    command: readStringField(value, "command").trim(),
    args: readStringArrayField(value, "args"),
    env: readStringMapField(readOwnField(value, "env")),
    url: readStringField(value, "url").trim(),
    headers: readStringMapField(readOwnField(value, "headers")),
    timeoutSeconds: readNumberField(value, "timeoutSeconds", 0),
    enabled: readBooleanField(value, "enabled", true),
    scopeJson: readStringField(value, "scopeJson") || "{}",
    description: readStringField(value, "description"),
    level: readStringField(value, "level") || "global",
    projectPath: readStringField(value, "projectPath"),
  };
}

function validateServerInput(server: McpServerInput): void {
  if (!server.id) throw new InvalidArgumentError("id must be a non-empty string");
  if (!server.label) throw new InvalidArgumentError("label must be a non-empty string");
  if (server.level === "project" && !server.projectPath.trim()) {
    throw new InvalidArgumentError("project-level MCP server requires a projectPath");
  }
  if (server.transport !== "stdio" && server.transport !== "http") {
    throw new InvalidArgumentError(`unsupported transport: ${server.transport}`);
  }
  if (server.transport === "stdio" && !server.command) {
    throw new InvalidArgumentError("stdio transport requires non-empty command");
  }
  if (server.transport === "http") {
    if (!server.url) throw new InvalidArgumentError("http transport requires non-empty url");
    validateHttpUrl(server.url);
  }
}

export function listMcpServers(
  store: NodeHostStore,
  projectPath = "",
  includeDisabled = false,
): ProtoMcpServersResponse {
  const servers = store
    .queryAll("SELECT * FROM mcp_servers ORDER BY created_at_ms ASC")
    .map(rowToProtoMcpServer)
    .filter((server) => (includeDisabled || server.enabled) && (!projectPath || isMcpServerActive(server, projectPath)));
  return { servers };
}

export function getMcpServer(store: NodeHostStore, id: string): ProtoMcpServerResponse {
  const row = store.queryOne("SELECT * FROM mcp_servers WHERE id = ?", id);
  return row ? { server: rowToProtoMcpServer(row), found: true } : { found: false };
}

export function setMcpServer(store: NodeHostStore, input: unknown): ProtoMcpServerResponse {
  const server = normalizeServerInput(input);
  validateServerInput(server);
  const saved = store.withImmediateTransaction(() => {
    const existing = store.queryOne("SELECT created_at_ms FROM mcp_servers WHERE id = ?", server.id);
    const now = store.nowMs();
    const createdAt = existing ? readNumber(existing, "created_at_ms") : now;
    store.db
      .prepare(
        `INSERT INTO mcp_servers (
          id, label, transport, command, args_json, env_json, url, headers_json,
          timeout_seconds, enabled, scope_json, description, level, project_path,
          created_at_ms, updated_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          label = excluded.label, transport = excluded.transport, command = excluded.command,
          args_json = excluded.args_json, env_json = excluded.env_json, url = excluded.url,
          headers_json = excluded.headers_json, timeout_seconds = excluded.timeout_seconds,
          enabled = excluded.enabled, scope_json = excluded.scope_json, description = excluded.description,
          level = excluded.level, project_path = excluded.project_path, updated_at_ms = excluded.updated_at_ms`,
      )
      .run(
        server.id,
        server.label,
        server.transport,
        server.command,
        JSON.stringify(server.args),
        JSON.stringify(server.env),
        server.url,
        JSON.stringify(server.headers),
        server.timeoutSeconds,
        server.enabled ? 1 : 0,
        server.scopeJson,
        server.description,
        server.level,
        server.projectPath,
        createdAt,
        now,
      );
    const row = store.queryOne("SELECT * FROM mcp_servers WHERE id = ?", server.id);
    if (!row) throw new NotFoundError("MCP server not found after save");
    return rowToProtoMcpServer(row);
  });
  return { server: saved, found: true };
}

export function deleteMcpServer(store: NodeHostStore, id: string): ProtoDeleteMcpServerResponse {
  const result = store.withImmediateTransaction(() =>
    store.db.prepare("DELETE FROM mcp_servers WHERE id = ?").run(id),
  );
  return { ok: Number(result.changes) > 0 };
}

function transferMcpServer(
  store: NodeHostStore,
  params: Record<string, unknown>,
): { server: Record<string, unknown> } {
  const id = typeof params.id === "string" ? params.id.trim() : "";
  const source = isPlainRecord(params.from) ? params.from : {};
  const target = isPlainRecord(params.to) ? params.to : {};
  const sourceLevel = typeof source.level === "string" && source.level ? source.level : "global";
  const targetLevel = typeof target.level === "string" && target.level ? target.level : "global";
  const sourceProject = typeof source.projectPath === "string" ? source.projectPath : "";
  const targetProject = typeof target.projectPath === "string" ? target.projectPath : "";
  if (!id || !["global", "project"].includes(sourceLevel) || !["global", "project"].includes(targetLevel)) {
    throw new InvalidArgumentError("MCP_INVALID: invalid transfer target");
  }
  if ((sourceLevel === "project" && !sourceProject) || (targetLevel === "project" && !targetProject)) {
    throw new InvalidArgumentError("MCP_INVALID: projectPath is required for project scope");
  }

  return store.withImmediateTransaction(() => {
    const row = store.queryOne("SELECT * FROM mcp_servers WHERE id = ?", id);
    if (!row) throw new NotFoundError(`MCP_INVALID: unknown MCP server ${id}`);
    const rowProject = readString(row, "project_path");
    const canonicalSource = capabilityPath(sourceProject);
    if (readString(row, "level", "global") !== sourceLevel || capabilityPath(rowProject) !== canonicalSource) {
      throw new InvalidArgumentError("MCP_INVALID: server does not belong to the source scope");
    }
    const canonicalTarget = targetLevel === "project" ? capabilityPath(targetProject) : "";
    if (sourceLevel === targetLevel && canonicalSource === capabilityPath(targetProject)) {
      return { server: desktopMcpServer(rowToProtoMcpServer(row)) };
    }
    const occupied = store.queryAll(
      "SELECT id, label FROM mcp_servers WHERE level = ? AND project_path = ? AND id != ?",
      targetLevel,
      canonicalTarget,
      id,
    );
    if (occupied.length >= 128) throw new InvalidArgumentError("MCP_INVALID: at most 128 MCP servers");
    const ids = new Set(occupied.map((item) => readString(item, "id").toLowerCase()));
    const labels = new Set(occupied.map((item) => readString(item, "label").toLowerCase()));
    let movedId = id;
    let movedLabel = readString(row, "label");
    for (let ordinal = 2; ids.has(movedId.toLowerCase()); ordinal += 1) {
      movedId = `${id.slice(0, Math.max(1, 64 - String(ordinal).length - 1)).replace(/-+$/, "")}-${ordinal}`;
      if (ordinal >= 1000) throw new InvalidArgumentError("MCP_INVALID: no free id at the destination");
    }
    for (let ordinal = 2; labels.has(movedLabel.toLowerCase()); ordinal += 1) {
      movedLabel = `${readString(row, "label")} (${ordinal})`;
      if (ordinal >= 1000) throw new InvalidArgumentError("MCP_INVALID: no free label at the destination");
    }
    store.db
      .prepare("UPDATE mcp_servers SET id = ?, label = ?, level = ?, project_path = ?, updated_at_ms = ? WHERE id = ?")
      .run(movedId, movedLabel, targetLevel, canonicalTarget, store.nowMs(), id);
    const moved = store.queryOne("SELECT * FROM mcp_servers WHERE id = ?", movedId);
    if (!moved) throw new NotFoundError("MCP_INVALID: transferred server was not found");
    return { server: desktopMcpServer(rowToProtoMcpServer(moved)) };
  });
}

function desktopMcpServer(server: ProtoMcpServerRecord): Record<string, unknown> {
  return {
    id: server.id,
    label: server.label,
    transport: server.transport,
    command: server.command,
    args: server.args,
    env: server.env,
    url: server.url,
    headers: server.headers,
    timeout_seconds: server.timeoutSeconds,
    enabled: server.enabled,
    scope_json: server.scopeJson,
    description: server.description,
    level: server.level,
    project_path: server.projectPath,
    created_at_ms: server.createdAtMs,
    updated_at_ms: server.updatedAtMs,
  };
}

function hasMcpCapability(store: NodeHostStore, sessionId: string, serverId: string): boolean {
  const allowed = [
    ["mcp.call", "mcp.call"],
    ["mcp", "mcp.call"],
    ["mcp", "mcp"],
    ["mcp.call", "tools.mcp"],
    [`mcp.${serverId}`, "mcp.call"],
    [`mcp.${serverId}`, `mcp.${serverId}`],
  ];
  return allowed.some(([capability, capabilityClass]) =>
    store.queryOne(
      "SELECT 1 FROM capability_grants WHERE session_id = ? AND capability = ? AND capability_class = ? AND revoked = 0 LIMIT 1",
      sessionId,
      capability,
      capabilityClass,
    ) !== null,
  );
}

function mcpAuditBase(store: NodeHostStore, sessionId: string, principal: string): Record<string, unknown> {
  const row = store.queryOne("SELECT project_root FROM sessions WHERE id = ?", sessionId);
  const projectRoot = readString(row ?? {}, "project_root");
  return {
    principal,
    sessionId,
    projectRootHash: createHash("sha256").update(projectRoot, "utf8").digest("hex"),
    capability: "mcp.call",
    capabilityClass: "mcp.call",
    decision: "denied",
    outcome: "denied",
  };
}

export function admitMcpTool(
  store: NodeHostStore,
  input: {
    sessionId: string;
    serverId: string;
    toolName: string;
    argumentsJson: string;
    turnId: string;
    runtimeGeneration: number;
    owner: string;
    leaseToken: string;
    principal: string;
    idempotencyKey: string;
    toolCallId: string;
  },
): ProtoMcpAdmissionResponse {
  const expectedPrincipal = input.turnId ? "agent-runtime" : "electron-main";
  const principal = input.principal || expectedPrincipal;
  if (principal !== expectedPrincipal) throw new PermissionDeniedError("invalid tool principal");
  const serverId = input.serverId.trim();
  const toolName = input.toolName.trim();
  if (!serverId || !toolName) throw new InvalidArgumentError("server_id and tool_name must be non-empty");
  if (input.idempotencyKey.length > 256) throw new InvalidArgumentError("idempotency_key must not exceed 256 characters");

  const requestHash = input.idempotencyKey
    ? createHash("sha256")
        .update(`${input.sessionId}:${serverId}:${toolName}:${input.argumentsJson}:${input.turnId}:${input.idempotencyKey}`, "utf8")
        .digest("hex")
    : "";
  const outcome = store.withImmediateTransaction<
    { ok: true; response: ProtoMcpAdmissionResponse } | { ok: false; error: Error }
  >(() => {
    ensureActiveSession(store, input.sessionId);
    if (input.turnId) {
      const lease = verifyTurnLeaseLocked(store, {
        turnId: input.turnId,
        sessionId: input.sessionId,
        runtimeGeneration: input.runtimeGeneration,
        owner: input.owner,
        leaseToken: input.leaseToken,
        forbidTaskTurn: true,
        createFenceError: (code) => new FailedPreconditionError(code),
      });
      if (!lease.ok) return { ok: false, error: lease.error };
    }

    const server = getMcpServer(store, serverId).server;
    let failure: Error | null = null;
    if (!server) failure = new NotFoundError(`mcp server not found: ${serverId}`);
    else if (!server.enabled) failure = new PermissionDeniedError(`mcp server ${serverId} is disabled`);
    else if (!isMcpServerActive(server, readString(store.queryOne("SELECT project_root FROM sessions WHERE id = ?", input.sessionId) ?? {}, "project_root"))) {
      failure = new PermissionDeniedError(`mcp server ${serverId} is not active in project`);
    } else if (!hasMcpCapability(store, input.sessionId, serverId)) {
      failure = new PermissionDeniedError("capability mcp.call not granted");
    }

    if (failure) {
      store.appendEvent("audit.mcp.denied", input.sessionId, {
        ...mcpAuditBase(store, input.sessionId, principal),
        serverId,
        serverPrincipal: `mcp:${serverId}`,
        toolName,
        toolCallId: input.toolCallId,
        reason: failure.message,
      });
      return { ok: false, error: failure };
    }

    const previous = store.readIdempotentResult(input.idempotencyKey, requestHash);
    if (previous) {
      if (!isMcpAdmissionResponse(previous)) throw new FailedPreconditionError("stored MCP admission is invalid");
      return { ok: true, response: previous };
    }

    const admissionId = store.generateId("adm_mcp");
    const eventRevision = store.appendEvent("audit.mcp.call", input.sessionId, {
      ...mcpAuditBase(store, input.sessionId, principal),
      decision: "allowed",
      outcome: "succeeded",
      serverId,
      serverPrincipal: `mcp:${serverId}`,
      toolName,
      toolCallId: input.toolCallId,
      admissionId,
    });
    const response: ProtoMcpAdmissionResponse = {
      admitted: true,
      sessionId: input.sessionId,
      serverId,
      toolName,
      requiredCapability: "mcp.call",
      serverPrincipal: `mcp:${serverId}`,
      admissionId,
      eventRevision,
      errorCode: "",
    };
    store.writeIdempotentResult(input.idempotencyKey, requestHash, response);
    return { ok: true, response };
  });
  if (!outcome.ok) throw outcome.error;
  return outcome.response;
}

export const registerMcpModule: HostControlModule = (registry, context) => {
  registry.registerCapability("mcp");
  registry.registerCapability("mcp.servers");
  registry.registerCapability("mcp.call");
  registry.registerUnary("ListMcpServers", (req) =>
    listMcpServers(context.store, readStringField(req, "projectPath"), readBooleanField(req, "includeDisabled")),
  );
  registry.registerUnary("GetMcpServer", (req) => getMcpServer(context.store, readStringField(req, "id")));
  registry.registerUnary("SetMcpServer", (req) =>
    setMcpServer(context.store, readOwnField(req, "server")),
  );
  registry.registerUnary("DeleteMcpServer", (req) =>
    deleteMcpServer(context.store, readStringField(req, "id")),
  );
  registry.registerUnary("AdmitMcpTool", (req) =>
    admitMcpTool(context.store, {
      sessionId: readStringField(req, "sessionId"),
      serverId: readStringField(req, "serverId"),
      toolName: readStringField(req, "toolName"),
      argumentsJson: readStringField(req, "argumentsJson"),
      turnId: readStringField(req, "turnId"),
      runtimeGeneration: readNumberField(req, "runtimeGeneration"),
      owner: readStringField(req, "owner"),
      leaseToken: readStringField(req, "leaseToken"),
      principal: readStringField(req, "principal"),
      idempotencyKey: readStringField(req, "idempotencyKey"),
      toolCallId: readStringField(req, "toolCallId"),
    }),
  );
  registry.registerDesktopMethod("mcp.transfer", (params) => transferMcpServer(context.store, params));
};
