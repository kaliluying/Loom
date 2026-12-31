import { dirname } from "node:path";
import {
  COMPUTER_USE_TOOL_CAPABILITY,
  COMPUTER_USE_TOOL_TO_COMMAND,
  type ComputerUseActivityEvent,
  type ComputerUseActivityPhase,
  type ComputerUseCapabilityClass,
  type ComputerUseGrantResult,
  type ComputerUseGrantSummary,
  type ComputerUseRunningApp,
  type ComputerUseScreenshotArtifact,
  type ComputerUseScreenshotError,
  type ComputerUseStatus,
  type ComputerUseToolName,
  type ComputerUseWireCommand,
  isComputerUseActTool,
  isComputerUseTool,
  isForbiddenComputerTarget,
  normalizeComputerUseBundleId,
  readComputerUseBundleId,
  readComputerUsePid,
} from "@loom/shared";
import { recordArtifact } from "./artifacts.js";
import {
  ComputerUseClient,
  ComputerUseClientError,
  type ComputerUseClientOptions,
} from "./computer-use-client.js";
import {
  assertAllowedComputerTarget,
  getForbiddenTargetSummary,
} from "./computer-use-forbidden.js";
import {
  FailedPreconditionError,
  InvalidArgumentError,
  NotFoundError,
  PermissionDeniedError,
  UnavailableError,
} from "./errors.js";
import { readOwnField } from "./rpc-fields.js";
import type { HostControlModule } from "./rpc-registry.js";
import { emitHostNotification } from "./settings-notifications.js";
import type { NodeHostStore } from "./store.js";

const BUNDLE_SCOPE_PREFIX = "bundle:";
const GLOBAL_GRANT_KV_NS = "computer_use_bundle_grants";
const COMPUTER_CAPABILITY_CLASSES: readonly ComputerUseCapabilityClass[] = [
  "computer.observe",
  "computer.act",
  "computer.system",
];

type ScreenshotPayload = {
  base64: string;
  mimeType: string;
  width: number;
  height: number;
  scaleFactor: number;
};

type ActiveAction = {
  controller: AbortController;
  sessionId: string;
  turnId?: string;
  toolCallId: string;
  phase: ComputerUseActivityPhase;
  toolName: string;
  bundleId?: string;
  appName?: string;
  startedAt: number;
};

export type ComputerUseServiceOptions = Omit<ComputerUseClientOptions, "hostDataDir"> & {
  hostDataDir?: string;
  onActivity?: (event: ComputerUseActivityEvent) => void;
};

function normalizeBundleId(raw: unknown): string {
  return normalizeComputerUseBundleId(raw);
}

function scopeForBundle(bundleId: string): string {
  return `${BUNDLE_SCOPE_PREFIX}${normalizeBundleId(bundleId)}`;
}

function bundleFromScope(scope: string): string | null {
  return scope.startsWith(BUNDLE_SCOPE_PREFIX) ? scope.slice(BUNDLE_SCOPE_PREFIX.length) : null;
}

function parseScreenshotError(value: unknown): ComputerUseScreenshotError | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const code = typeof record.code === "string" ? record.code.trim() : "";
  const message = typeof record.message === "string" ? record.message.trim() : "";
  if (!code || !message) return undefined;
  return { code, message };
}

function isScreenshotPayload(value: unknown): value is ScreenshotPayload {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.base64 === "string" &&
    record.base64.length > 0 &&
    typeof record.mimeType === "string" &&
    (record.mimeType === "image/jpeg" || record.mimeType === "image/png") &&
    typeof record.width === "number" &&
    typeof record.height === "number"
  );
}

function readBundleFromArgsOrResponse(
  args: Record<string, unknown>,
  response?: Record<string, unknown>,
): string | null {
  const fromArgs = readComputerUseBundleId(args);
  if (fromArgs) return fromArgs;
  const app = response?.app;
  if (app && typeof app === "object") {
    const fromApp = normalizeBundleId((app as Record<string, unknown>).bundleId);
    if (fromApp) return fromApp;
  }
  return null;
}

function readAppName(response?: Record<string, unknown>): string | undefined {
  const app = response?.app;
  if (app && typeof app === "object") {
    const name = (app as Record<string, unknown>).name;
    if (typeof name === "string" && name.trim()) return name.trim();
  }
  return undefined;
}

function readGrantAppName(store: NodeHostStore, bundleId: string): string | undefined {
  const row = store.queryOne(
    "SELECT value_json FROM kv WHERE ns = ? AND key = ? LIMIT 1",
    GLOBAL_GRANT_KV_NS,
    normalizeBundleId(bundleId),
  );
  if (!row) return undefined;
  try {
    const parsed = JSON.parse(String(row.value_json ?? "{}")) as Partial<ComputerUseGrantSummary>;
    return typeof parsed.appName === "string" && parsed.appName.trim() ? parsed.appName.trim() : undefined;
  } catch {
    return undefined;
  }
}

function readActiveSession(store: NodeHostStore, sessionId: string): boolean {
  if (!sessionId.trim()) return false;
  return Boolean(
    store.queryOne("SELECT id FROM sessions WHERE id = ? AND status != 'soft_deleted'", sessionId),
  );
}

function writeAuditEvent(
  store: NodeHostStore,
  eventType: "audit.computer.action" | "audit.computer.denied",
  sessionId: string,
  payload: Record<string, unknown>,
): void {
  if (!sessionId || !readActiveSession(store, sessionId)) return;
  store.withImmediateTransaction(() => {
    store.appendEvent(eventType, sessionId, payload);
  });
}

function queryGlobalGrants(store: NodeHostStore): ComputerUseGrantSummary[] {
  const rows = store.queryAll(
    "SELECT key, value_json, updated_at FROM kv WHERE ns = ? ORDER BY updated_at DESC",
    GLOBAL_GRANT_KV_NS,
  );
  const grants: ComputerUseGrantSummary[] = [];
  for (const row of rows) {
    try {
      const parsed = JSON.parse(String(row.value_json ?? "{}")) as Partial<ComputerUseGrantSummary>;
      const bundleId = normalizeBundleId(parsed.bundleId ?? row.key);
      if (!bundleId || isForbiddenComputerTarget(bundleId)) continue;
      grants.push({
        id: typeof parsed.id === "string" && parsed.id ? parsed.id : `global:${bundleId}`,
        bundleId,
        ...(typeof parsed.appName === "string" && parsed.appName.trim() ? { appName: parsed.appName.trim() } : {}),
        capability: typeof parsed.capability === "string" && parsed.capability ? parsed.capability : "computer.act",
        grantedAt: typeof parsed.grantedAt === "number" ? parsed.grantedAt : Number(row.updated_at ?? 0),
      });
    } catch {
      // Ignore malformed kv entries.
    }
  }
  return grants;
}

function hasGlobalBundleGrant(
  store: NodeHostStore,
  bundleId: string,
  capability: ComputerUseCapabilityClass,
): boolean {
  const row = store.queryOne(
    "SELECT value_json FROM kv WHERE ns = ? AND key = ? LIMIT 1",
    GLOBAL_GRANT_KV_NS,
    normalizeBundleId(bundleId),
  );
  if (!row) return false;
  try {
    const parsed = JSON.parse(String(row.value_json ?? "{}")) as Partial<ComputerUseGrantSummary>;
    return (parsed.capability ?? "computer.act") === capability;
  } catch {
    return false;
  }
}

function queryGrants(store: NodeHostStore, sessionId?: string): ComputerUseGrantSummary[] {
  const sql = sessionId
    ? "SELECT id, project_root, capability_class, created_at_ms FROM capability_grants WHERE session_id = ? AND capability_class IN ('computer.observe', 'computer.act', 'computer.system') AND revoked = 0 ORDER BY created_at_ms DESC"
    : "SELECT id, project_root, capability_class, created_at_ms FROM capability_grants WHERE capability_class IN ('computer.observe', 'computer.act', 'computer.system') AND revoked = 0 ORDER BY created_at_ms DESC";
  const rows = sessionId ? store.queryAll(sql, sessionId) : store.queryAll(sql);
  const grants: ComputerUseGrantSummary[] = [...queryGlobalGrants(store)];
  const seen = new Set(grants.map((g) => `${g.bundleId}:${g.capability}`));
  for (const row of rows) {
    const bundleId = bundleFromScope(String(row.project_root ?? ""));
    if (!bundleId) continue;
    const capability = String(row.capability_class);
    const key = `${bundleId}:${capability}`;
    if (seen.has(key)) continue;
    seen.add(key);
    grants.push({
      id: String(row.id),
      bundleId,
      capability,
      grantedAt: Number(row.created_at_ms),
    });
  }
  return grants;
}

function hasBundleGrant(
  store: NodeHostStore,
  sessionId: string,
  bundleId: string,
  capability: ComputerUseCapabilityClass,
): boolean {
  const normalized = normalizeBundleId(bundleId);
  if (hasGlobalBundleGrant(store, normalized, capability)) return true;
  const row = store.queryOne(
    "SELECT 1 FROM capability_grants WHERE session_id = ? AND project_root = ? AND capability = ? AND capability_class = ? AND revoked = 0 LIMIT 1",
    sessionId,
    scopeForBundle(normalized),
    capability,
    capability,
  );
  return row !== null;
}

function mapClientErrorToHostError(error: ComputerUseClientError): Error {
  const withCode = (hostError: Error): Error =>
    Object.assign(hostError, { errorCode: error.code });
  switch (error.code) {
    case "forbidden_target":
      return withCode(new PermissionDeniedError(`forbidden_target: ${error.message}`));
    case "ax_not_granted":
    case "sc_not_granted":
      return withCode(new PermissionDeniedError(`${error.code}: ${error.message}`));
    case "invalid_arg":
      return withCode(new InvalidArgumentError(error.message));
    case "app_not_found":
    case "element_not_found":
      return withCode(new NotFoundError(error.message));
    case "unsupported_platform":
    case "screen_locked":
      return withCode(new FailedPreconditionError(error.message));
    case "capture_busy":
      return withCode(new UnavailableError(error.message));
    default:
      return error;
  }
}

export class ComputerUseService {
  readonly store: NodeHostStore;
  readonly client: ComputerUseClient;
  private readonly onActivity?: (event: ComputerUseActivityEvent) => void;
  private readonly activeActions = new Map<string, ActiveAction>();
  private readonly appNameByBundleId = new Map<string, string>();

  constructor(store: NodeHostStore, options: ComputerUseServiceOptions = {}) {
    this.store = store;
    this.onActivity = options.onActivity;
    const hostDataDir = options.hostDataDir ?? process.env.LOOM_DATA_DIR?.trim() ?? dirname(store.dbPath);
    this.client = new ComputerUseClient({
      ...options,
      hostDataDir,
    });
    this.store.registerCloseHook(() => this.client.shutdown());
  }

  private rememberAppName(bundleId: string | null | undefined, name: string | undefined): void {
    const normalized = normalizeBundleId(bundleId);
    const trimmed = typeof name === "string" ? name.trim() : "";
    if (normalized && trimmed) {
      this.appNameByBundleId.set(normalized, trimmed);
    }
  }

  private resolveCachedAppName(
    bundleId: string | undefined,
    args: Record<string, unknown>,
  ): string | undefined {
    const normalized = normalizeBundleId(bundleId);
    if (normalized) {
      const cached = this.appNameByBundleId.get(normalized);
      if (cached) return cached;
      const fromGrant = readGrantAppName(this.store, normalized);
      if (fromGrant) {
        this.appNameByBundleId.set(normalized, fromGrant);
        return fromGrant;
      }
    }
    const fromArgs = typeof args.appName === "string" ? args.appName.trim() : "";
    return fromArgs || undefined;
  }

  private emitActivity(event: ComputerUseActivityEvent): void {
    this.onActivity?.(event);
    try {
      emitHostNotification(this.store, "computerUse:activity", event);
    } catch {
      // Activity notifications are best-effort and must not fail actions.
    }
  }

  grantBundleAccess(input: {
    sessionId?: string;
    bundleId: string;
    appName?: string;
    capability?: ComputerUseCapabilityClass;
  }): ComputerUseGrantSummary {
    const sessionId = typeof input.sessionId === "string" ? input.sessionId.trim() : "";
    const bundleId = normalizeBundleId(input.bundleId);
    const appName = typeof input.appName === "string" && input.appName.trim() ? input.appName.trim() : undefined;
    const capability = input.capability ?? "computer.act";
    if (!bundleId) {
      throw new InvalidArgumentError("bundleId is required for Computer Use grant");
    }
    if (sessionId && !readActiveSession(this.store, sessionId)) {
      throw new InvalidArgumentError("Valid active sessionId is required for Computer Use grant");
    }
    try {
      assertAllowedComputerTarget(bundleId);
    } catch (error) {
      if (sessionId) {
        writeAuditEvent(this.store, "audit.computer.denied", sessionId, {
          principal: "electron-main",
          sessionId,
          capability,
          bundleId,
          reason: "forbidden_target",
          decision: "denied",
        });
      }
      throw error;
    }
    const id = this.store.generateId("grant");
    const now = this.store.nowMs();
    if (!sessionId) {
      const entry: ComputerUseGrantSummary = {
        id,
        bundleId,
        ...(appName ? { appName } : {}),
        capability,
        grantedAt: now,
      };
      this.store.withImmediateTransaction(() => {
        this.store.db
          .prepare(
            "INSERT OR REPLACE INTO kv(ns,key,value_json,updated_at) VALUES(?,?,?,?)",
          )
          .run(GLOBAL_GRANT_KV_NS, bundleId, JSON.stringify(entry), now);
      });
      return entry;
    }
    const scope = scopeForBundle(bundleId);
    this.store.withImmediateTransaction(() => {
      this.store.db
        .prepare(
          "INSERT INTO capability_grants(id,session_id,project_root,capability,capability_class,revoked,created_at_ms) VALUES(?,?,?,?,?,0,?)",
        )
        .run(id, sessionId, scope, capability, capability, now);
      this.store.appendEvent("capability.granted", sessionId, {
        principal: "electron-main",
        sessionId,
        bundleId,
        capability,
        capabilityClass: capability,
        decision: "allowed",
        outcome: "granted",
        grantId: id,
      });
    });
    return { id, bundleId, ...(appName ? { appName } : {}), capability, grantedAt: now };
  }

  async resolveTargetBundle(pid: number): Promise<{
    bundleId: string | null;
    name?: string;
    forbidden: boolean;
  }> {
    if (!Number.isInteger(pid) || pid <= 0) {
      return { bundleId: null, forbidden: false };
    }
    const supported = this.client.isSupported();
    const helperAvailable = this.client.getHelperPath() !== null || this.client.getSocketPath() !== null;
    if (!supported || !helperAvailable) return { bundleId: null, forbidden: false };
    try {
      const listed = await this.client.send("list_apps", undefined, { timeoutMs: 3_000 });
      const rawApps = Array.isArray(listed.apps) ? listed.apps : [];
      const matched = rawApps.find(
        (entry) =>
          entry &&
          typeof entry === "object" &&
          (entry as Record<string, unknown>).pid === pid,
      ) as Record<string, unknown> | undefined;
      if (!matched) return { bundleId: null, forbidden: false };
      const normalized = normalizeBundleId(matched.bundleId);
      if (!normalized) return { bundleId: null, forbidden: false };
      const name = typeof matched.name === "string" && matched.name.trim() ? matched.name.trim() : undefined;
      this.rememberAppName(normalized, name);
      return {
        bundleId: normalized,
        ...(name ? { name } : {}),
        forbidden: isForbiddenComputerTarget(normalized),
      };
    } catch {
      return { bundleId: null, forbidden: false };
    }
  }

  async listRunningApps(): Promise<{ apps: ComputerUseRunningApp[] }> {
    const supported = this.client.isSupported();
    const helperAvailable = this.client.getHelperPath() !== null || this.client.getSocketPath() !== null;
    if (!supported || !helperAvailable) return { apps: [] };
    try {
      const listed = await this.client.send("list_apps", undefined, { timeoutMs: 3_000 });
      const rawApps = Array.isArray(listed.apps) ? listed.apps : [];
      const apps: ComputerUseRunningApp[] = [];
      for (const entry of rawApps) {
        if (!entry || typeof entry !== "object") continue;
        const record = entry as Record<string, unknown>;
        const rawBundleId = typeof record.bundleId === "string" ? record.bundleId.trim() : "";
        const normalizedBundleId = normalizeBundleId(rawBundleId);
        const pid = typeof record.pid === "number" && Number.isInteger(record.pid) && record.pid > 0
          ? record.pid
          : 0;
        if (!normalizedBundleId || pid <= 0 || isForbiddenComputerTarget(normalizedBundleId)) continue;
        const resolvedName = typeof record.name === "string" && record.name.trim() ? record.name.trim() : rawBundleId;
        if (typeof record.name === "string" && record.name.trim()) {
          this.rememberAppName(normalizedBundleId, resolvedName);
        }
        apps.push({
          name: resolvedName,
          bundleId: rawBundleId,
          pid,
          ...(typeof record.hidden === "boolean" ? { hidden: record.hidden } : {}),
          ...(typeof record.windowCount === "number" ? { windowCount: record.windowCount } : {}),
        });
      }
      return { apps };
    } catch {
      return { apps: [] };
    }
  }

  async getComputerUseStatus(
    sessionId?: string,
    options?: { refresh?: boolean },
  ): Promise<ComputerUseStatus> {
    const supported = this.client.isSupported();
    const helperPath = this.client.getHelperPath();
    const helperAvailable = helperPath !== null || this.client.getSocketPath() !== null;
    let accessibility = false;
    let screenRecording = false;
    if (supported && helperAvailable) {
      try {
        let perms = await this.client.send("permissions", undefined, { timeoutMs: 3_000 });
        accessibility = perms.accessibility === true;
        screenRecording = perms.screenRecording === true;
        // On macOS, long-lived helpers cache TCC status (notably Screen Recording)
        // for the lifetime of the process. On explicit refresh, restart the helper
        // once so newly granted System Settings permissions take effect immediately.
        if (
          options?.refresh === true &&
          (!accessibility || !screenRecording) &&
          this.activeActions.size === 0 &&
          !this.client.hasPendingRequests()
        ) {
          const restarted = await this.client.restart();
          if (restarted) {
            perms = await this.client.send("permissions", undefined, { timeoutMs: 3_000 });
            accessibility = perms.accessibility === true;
            screenRecording = perms.screenRecording === true;
          }
        }
      } catch {
        // Report unavailable permissions without failing status queries.
      }
    }
    return {
      supported,
      platform: process.platform,
      accessibility,
      screenRecording,
      helperPath,
      helperAvailable,
      grants: queryGrants(this.store, sessionId),
      forbiddenCategories: getForbiddenTargetSummary(),
    };
  }

  async requestComputerUseGrant(options?: { openSettings?: boolean }): Promise<ComputerUseGrantResult> {
    if (!this.client.isSupported()) {
      return {
        prompted: false,
        accessibility: false,
        screenRecording: false,
        error: `Computer Use is not supported on ${process.platform}`,
      };
    }
    const helperAvailable =
      this.client.getHelperPath() !== null || this.client.getSocketPath() !== null;
    if (!helperAvailable) {
      return {
        prompted: false,
        accessibility: false,
        screenRecording: false,
        error: "Loom Computer Use helper binary was not found",
      };
    }
    try {
      const result = await this.client.send(
        "grant",
        options?.openSettings !== undefined ? { openSettings: options.openSettings } : undefined,
      );
      const settingsPane =
        result.settingsPane === "accessibility" || result.settingsPane === "screenRecording"
          ? result.settingsPane
          : undefined;
      return {
        prompted: result.prompted === true,
        accessibility: result.accessibility === true,
        screenRecording: result.screenRecording === true,
        ...(typeof result.openedSettings === "boolean"
          ? { openedSettings: result.openedSettings }
          : {}),
        ...(settingsPane ? { settingsPane } : {}),
      };
    } catch (error) {
      if (error instanceof ComputerUseClientError && error.code === "helper_unavailable") {
        return {
          prompted: false,
          accessibility: false,
          screenRecording: false,
          error: error.message,
        };
      }
      throw error;
    }
  }

  revokeComputerUseGrant(input: { bundleId: string; capability?: string; grantId?: string }): { revoked: boolean } {
    const bundleId = normalizeBundleId(input.bundleId);
    if (!bundleId) throw new InvalidArgumentError("bundleId is required");
    const scope = scopeForBundle(bundleId);
    const capability = typeof input.capability === "string" && input.capability.trim()
      ? input.capability.trim()
      : null;
    const grantId = typeof input.grantId === "string" && input.grantId.trim()
      ? input.grantId.trim()
      : null;
    let changes = 0;
    this.store.withImmediateTransaction(() => {
      const result = grantId
        ? this.store.db
            .prepare(
              "UPDATE capability_grants SET revoked = 1 WHERE id = ? AND project_root = ? AND revoked = 0",
            )
            .run(grantId, scope)
        : capability
          ? this.store.db
              .prepare(
                "UPDATE capability_grants SET revoked = 1 WHERE project_root = ? AND capability_class = ? AND revoked = 0",
              )
              .run(scope, capability)
          : this.store.db
              .prepare(
                "UPDATE capability_grants SET revoked = 1 WHERE project_root = ? AND capability_class IN ('computer.observe', 'computer.act', 'computer.system') AND revoked = 0",
              )
              .run(scope);
      changes = Number(result.changes);
      const kvRow = this.store.queryOne(
        "SELECT value_json FROM kv WHERE ns = ? AND key = ? LIMIT 1",
        GLOBAL_GRANT_KV_NS,
        bundleId,
      );
      if (kvRow) {
        let shouldDelete = false;
        if (!grantId && !capability) {
          shouldDelete = true;
        } else {
          try {
            const parsed = JSON.parse(String(kvRow.value_json ?? "{}")) as Partial<ComputerUseGrantSummary>;
            if (grantId ? parsed.id === grantId : (parsed.capability ?? "computer.act") === capability) {
              shouldDelete = true;
            }
          } catch {
            shouldDelete = !grantId;
          }
        }
        if (shouldDelete) {
          const kvRes = this.store.db
            .prepare("DELETE FROM kv WHERE ns = ? AND key = ?")
            .run(GLOBAL_GRANT_KV_NS, bundleId);
          changes += Number(kvRes.changes);
        }
      }
    });
    return { revoked: changes > 0 };
  }

  abortActive(sessionId?: string): { aborted: boolean } {
    let aborted = false;
    for (const [key, entry] of this.activeActions.entries()) {
      if (!sessionId || entry.sessionId === sessionId) {
        entry.controller.abort();
        this.activeActions.delete(key);
        aborted = true;
      }
    }
    return { aborted };
  }

  async executeComputerUseAction(input: {
    sessionId: string;
    turnId?: string;
    toolCallId: string;
    toolName: ComputerUseToolName | string;
    args?: Record<string, unknown>;
    signal?: AbortSignal;
    principal?: string;
    requireBundleGrant?: boolean;
  }): Promise<Record<string, unknown>> {
    const { sessionId, turnId, toolCallId } = input;
    const args = input.args ?? {};
    const principal = input.principal ?? "agent-runtime";
    if (!isComputerUseTool(input.toolName)) {
      throw new InvalidArgumentError(`Unknown Computer Use tool: ${input.toolName}`);
    }
    const toolName = input.toolName;
    const cmd: ComputerUseWireCommand = COMPUTER_USE_TOOL_TO_COMMAND[toolName];
    const capability: ComputerUseCapabilityClass = COMPUTER_USE_TOOL_CAPABILITY[toolName];
    const isAct = isComputerUseActTool(toolName);
    const shouldEmitActivity = isAct || toolName === "ComputerAppState";
    const phase: ComputerUseActivityPhase = isAct ? "act" : "observe";
    const requiresTargetBundle = isAct || toolName === "ComputerAppState";
    let targetBundleId = readComputerUseBundleId(args);
    let resolvedStartAppName: string | undefined;
    const numericPid = readComputerUsePid(args);

    // 0. Resolve pid -> bundleId before policy checks; fail closed if unverified.
    if (requiresTargetBundle && !targetBundleId && numericPid !== null) {
      try {
        const listed = await this.client.send("list_apps", undefined, { timeoutMs: 3_000 });
        const apps = Array.isArray(listed.apps) ? listed.apps : [];
        const matched = apps.find(
          (entry) =>
            entry &&
            typeof entry === "object" &&
            (entry as Record<string, unknown>).pid === numericPid,
        ) as Record<string, unknown> | undefined;
        targetBundleId = normalizeBundleId(matched?.bundleId);
        const matchedName = typeof matched?.name === "string" ? matched.name.trim() : "";
        if (targetBundleId && matchedName) {
          resolvedStartAppName = matchedName;
          this.rememberAppName(targetBundleId, matchedName);
        }
      } catch {
        targetBundleId = "";
      }
      if (!targetBundleId) {
        writeAuditEvent(this.store, "audit.computer.denied", sessionId, {
          principal,
          sessionId,
          turnId,
          toolCallId,
          toolName,
          capability,
          pid: numericPid,
          reason: "unresolved_bundle_id",
          decision: "denied",
        });
        throw new PermissionDeniedError(
          `Unable to verify bundleId for target pid ${numericPid}`,
        );
      }
    }

    if (requiresTargetBundle && !targetBundleId) {
      writeAuditEvent(this.store, "audit.computer.denied", sessionId, {
        principal,
        sessionId,
        turnId,
        toolCallId,
        toolName,
        capability,
        reason: "missing_bundle_id",
        decision: "denied",
      });
      throw new PermissionDeniedError(`bundleId is required for ${toolName}`);
    }

    const effectiveArgs: Record<string, unknown> =
      requiresTargetBundle && targetBundleId
        ? { ...args, bundleId: targetBundleId }
        : args;

    // 1. Host-side hard blocklist (non-bypassable).
    if (targetBundleId) {
      try {
        assertAllowedComputerTarget(targetBundleId);
      } catch (error) {
        writeAuditEvent(this.store, "audit.computer.denied", sessionId, {
          principal,
          sessionId,
          turnId,
          toolCallId,
          toolName,
          capability,
          bundleId: targetBundleId,
          reason: "forbidden_target",
          decision: "denied",
        });
        throw error;
      }
    }

    // 2. Enforce per-bundleId capability grant for computer.act when required.
    if (isAct && input.requireBundleGrant !== false) {
      if (!hasBundleGrant(this.store, sessionId, targetBundleId, "computer.act")) {
        writeAuditEvent(this.store, "audit.computer.denied", sessionId, {
          principal,
          sessionId,
          turnId,
          toolCallId,
          toolName,
          capability,
          bundleId: targetBundleId,
          reason: "grant_required",
          decision: "denied",
        });
        throw new PermissionDeniedError(
          `computer.act grant required for bundle ${targetBundleId}`,
        );
      }
    }

    const actionController = new AbortController();
    const combinedSignal = input.signal
      ? AbortSignal.any([input.signal, actionController.signal])
      : actionController.signal;
    const activityToolCallId = toolCallId.trim() || this.store.generateId("cu_call");
    const actionKey = `${sessionId}:${activityToolCallId}`;
    const startedAt = Date.now();
    if (!resolvedStartAppName) {
      resolvedStartAppName = this.resolveCachedAppName(targetBundleId || undefined, args);
    }
    let resolvedEndAppName = resolvedStartAppName;
    if (shouldEmitActivity) {
      this.activeActions.set(actionKey, {
        controller: actionController,
        sessionId,
        turnId,
        toolCallId: activityToolCallId,
        phase,
        toolName,
        ...(resolvedStartAppName ? { appName: resolvedStartAppName } : {}),
        ...(targetBundleId ? { bundleId: targetBundleId } : {}),
        startedAt,
      });
      this.emitActivity({
        active: true,
        sessionId,
        ...(turnId ? { turnId } : {}),
        toolCallId: activityToolCallId,
        phase,
        toolName,
        ...(resolvedStartAppName ? { appName: resolvedStartAppName } : {}),
        ...(targetBundleId ? { bundleId: targetBundleId } : {}),
        startedAt,
      });
    }

    let response: Record<string, unknown>;
    try {
      response = await this.client.send(cmd, effectiveArgs, { signal: combinedSignal });
      const responseAppName = readAppName(response);
      const responseBundleId = readBundleFromArgsOrResponse(args, response) ?? targetBundleId;
      if (responseAppName) {
        resolvedEndAppName = responseAppName;
        this.rememberAppName(responseBundleId, responseAppName);
      }
    } catch (error) {
      if (error instanceof ComputerUseClientError) {
        if (error.code === "forbidden_target") {
          writeAuditEvent(this.store, "audit.computer.denied", sessionId, {
            principal,
            sessionId,
            turnId,
            toolCallId,
            toolName,
            capability,
            bundleId: targetBundleId || undefined,
            reason: "forbidden_target",
            source: "helper",
            decision: "denied",
          });
        }
        throw mapClientErrorToHostError(error);
      }
      throw error;
    } finally {
      if (shouldEmitActivity) {
        this.activeActions.delete(actionKey);
        this.emitActivity({
          active: false,
          sessionId,
          ...(turnId ? { turnId } : {}),
          toolCallId: activityToolCallId,
          phase,
          toolName,
          ...(resolvedEndAppName ? { appName: resolvedEndAppName } : {}),
          ...(targetBundleId ? { bundleId: targetBundleId } : {}),
          startedAt,
        });
      }
    }

    const resolvedBundleId = readBundleFromArgsOrResponse(args, response);
    const appName = readAppName(response);

    // 3. Persist screenshot into Host-managed Artifact store (single source of truth).
    let screenshotArtifact: ComputerUseScreenshotArtifact | undefined;
    const rawScreenshot = response.screenshot;
    const rawScreenshotError = response.screenshotError;
    const outputData: Record<string, unknown> = { ...response };
    delete outputData.screenshotError;
    const normalizedScreenshotError = parseScreenshotError(rawScreenshotError);
    if (normalizedScreenshotError) {
      outputData.screenshotError = normalizedScreenshotError;
    }
    if (isScreenshotPayload(rawScreenshot)) {
      const bytes = Buffer.from(rawScreenshot.base64, "base64");
      if (bytes.length > 0 && readActiveSession(this.store, sessionId)) {
        const metadata = await recordArtifact(
          this.store,
          sessionId,
          toolCallId,
          bytes,
          rawScreenshot.mimeType,
          combinedSignal,
        );
        screenshotArtifact = {
          artifactId: metadata.id,
          mimeType: metadata.mediaType,
          width: rawScreenshot.width,
          height: rawScreenshot.height,
          scaleFactor: rawScreenshot.scaleFactor ?? 1,
          size: metadata.size,
          sha256: metadata.sha256,
        };
        delete outputData.screenshot;
        outputData.screenshotArtifact = screenshotArtifact;
      }
    }

    writeAuditEvent(this.store, "audit.computer.action", sessionId, {
      principal,
      sessionId,
      turnId,
      toolCallId,
      toolName,
      capability,
      bundleId: resolvedBundleId ?? undefined,
      appName,
      decision: "allowed",
      artifactId: screenshotArtifact?.artifactId,
      outcome: "succeeded",
    });

    return outputData;
  }
}

const serviceByStore = new WeakMap<NodeHostStore, ComputerUseService>();

export function getComputerUseService(store: NodeHostStore): ComputerUseService {
  let service = serviceByStore.get(store);
  if (!service) {
    service = new ComputerUseService(store);
    serviceByStore.set(store, service);
  }
  return service;
}

export const registerComputerUseModule: HostControlModule = (registry, context) => {
  for (const capability of COMPUTER_CAPABILITY_CLASSES) {
    registry.registerCapability(capability);
  }
  const service = getComputerUseService(context.store);
  registry.registerDesktopMethod("computerUse.getStatus", (params) => {
    const sessionId = readOwnField(params, "sessionId");
    const refresh = readOwnField(params, "refresh");
    return service.getComputerUseStatus(
      typeof sessionId === "string" ? sessionId : undefined,
      { refresh: refresh === true },
    );
  });
  registry.registerDesktopMethod("computerUse.requestGrant", (params) => {
    const openSettings = readOwnField(params, "openSettings");
    return service.requestComputerUseGrant(
      typeof openSettings === "boolean" ? { openSettings } : undefined,
    );
  });
  registry.registerDesktopMethod("computerUse.listApps", () => service.listRunningApps());
  registry.registerDesktopMethod("computerUse.resolveTargetBundle", (params) => {
    const pid = readOwnField(params, "pid");
    return service.resolveTargetBundle(typeof pid === "number" ? pid : 0);
  });
  registry.registerDesktopMethod("computerUse.grantBundle", (params) => {
    const sessionId = readOwnField(params, "sessionId");
    const bundleId = String(readOwnField(params, "bundleId") ?? "");
    const appName = readOwnField(params, "appName");
    const capability = readOwnField(params, "capability");
    return service.grantBundleAccess({
      ...(typeof sessionId === "string" && sessionId.trim() ? { sessionId: sessionId.trim() } : {}),
      bundleId,
      ...(typeof appName === "string" && appName.trim() ? { appName: appName.trim() } : {}),
      ...(capability === "computer.observe" || capability === "computer.act" || capability === "computer.system"
        ? { capability }
        : {}),
    });
  });
  registry.registerDesktopMethod("computerUse.revokeGrant", (params) => {
    const bundleId = String(readOwnField(params, "bundleId") ?? "");
    const capability = readOwnField(params, "capability");
    const grantId = readOwnField(params, "grantId");
    return service.revokeComputerUseGrant({
      bundleId,
      ...(typeof capability === "string" ? { capability } : {}),
      ...(typeof grantId === "string" ? { grantId } : {}),
    });
  });
  registry.registerDesktopMethod("computerUse.abortActive", (params) => {
    const sessionId = readOwnField(params, "sessionId");
    return service.abortActive(typeof sessionId === "string" ? sessionId : undefined);
  });
  registry.registerDesktopMethod("computerUse.execute", (params) => {
    const sessionId = String(readOwnField(params, "sessionId") ?? "");
    const turnId = readOwnField(params, "turnId");
    const toolCallId = String(readOwnField(params, "toolCallId") ?? "");
    const toolName = String(readOwnField(params, "toolName") ?? "");
    const rawArgs = readOwnField(params, "args");
    const requireBundleGrant = readOwnField(params, "requireBundleGrant");
    return service.executeComputerUseAction({
      sessionId,
      ...(typeof turnId === "string" ? { turnId } : {}),
      toolCallId,
      toolName,
      args: rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)
        ? (rawArgs as Record<string, unknown>)
        : {},
      ...(typeof requireBundleGrant === "boolean" ? { requireBundleGrant } : {}),
    });
  });
};
