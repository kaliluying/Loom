import { codedError } from "../../../../../../../apps/desktop/electron/main/coded-error.ts";
import {
  type AgentStatus,
  type SessionSource,
} from "@pi-desktop/shared";
import type { AgentSidecar } from "../../../../../../../apps/desktop/electron/main/agent-sidecar";
import type { AgentHostBridge } from "../../../../../../../apps/desktop/electron/main/agent-host-bridge";
import { DESKTOP_PRINCIPAL } from "../../../../../../../apps/desktop/electron/main/agent-host-bridge";
import type { LiveWorkAdmission, LiveWorkPort, WorkSnapshot } from "@pi-desktop/host-runtime";
import { localNativeProjectPaths } from "../../../../../../../apps/desktop/electron/main/services/session-search";

export type LiveWorkSessionRecord = {
  id: string;
  source: SessionSource;
  title: string;
  projectId?: string;
  projectPath?: string;
  workspaceLabel?: string;
  hostLabel?: string;
  providerId?: string;
  modelId?: string;
  mode: "agent" | "plan" | "goal";
  permissionMode?: string;
  activeTurnId?: string;
  status?: string;
  canPrompt?: boolean;
  canStop?: boolean;
  readOnlyReason?: string;
};

type HostRpc = { call<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T> };
type SidecarRpc = Pick<AgentSidecar, "call" | "onNotification">;

export type LiveWorkBackendPortOptions = {
  getHost: () => HostRpc | null;
  getSidecar: () => SidecarRpc | null;
  getAgentHostBridge: () => AgentHostBridge | null;
  requireSelectedSession: (sessionId: string, callId?: string) => Promise<LiveWorkSessionRecord>;
  requireCallScope: (callId: string, sessionId: string) => { workspaceIdentity: string | null };
  observeTurnTarget: (sessionId: string) => string | null;
};

export async function listLiveWorkSessions(input: {
  getHost: () => HostRpc | null;
  getSidecar: () => SidecarRpc | null;
}): Promise<LiveWorkSessionRecord[]> {
  const host = input.getHost();
  if (!host) throw Object.assign(new Error("Local Host is unavailable"), { errorCode: "LIVE_WORK_NOT_READY" });
  const sidecar = input.getSidecar();
  const [projectPaths, desktopResult] = await Promise.all([
    localNativeProjectPaths(host),
    host.call<{ sessions?: Array<Record<string, unknown>> }>("session.list"),
  ]);
  const nativeResult = sidecar
    ? await sidecar.call<{ sessions?: Array<Record<string, unknown>> }>("native.session.list", { projectPaths })
    : { sessions: [] as Array<Record<string, unknown>> };
  const desktop: LiveWorkSessionRecord[] = (desktopResult.sessions ?? []).flatMap((session) => {
    if (typeof session.id !== "string" || !session.id.trim() || (session.source !== undefined && session.source !== "desktop")) return [];
    return [{
      id: session.id,
      source: "desktop",
      title: typeof session.title === "string" ? session.title : "",
      ...(typeof session.projectId === "string" ? { projectId: session.projectId } : {}),
      ...(typeof session.projectPath === "string" ? { projectPath: session.projectPath } : {}),
      ...(typeof session.providerId === "string" ? { providerId: session.providerId } : {}),
      ...(typeof session.modelId === "string" ? { modelId: session.modelId } : {}),
      mode: session.mode === "plan" || session.mode === "goal" ? session.mode : "agent",
      ...(typeof session.permissionMode === "string" ? { permissionMode: session.permissionMode } : {}),
    }];
  });
  const native: LiveWorkSessionRecord[] = (nativeResult.sessions ?? []).flatMap((session) => {
    if (typeof session.id !== "string" || !session.id.startsWith("native-pi:")) return [];
    const capabilities = session.capabilities && typeof session.capabilities === "object"
      ? session.capabilities as Record<string, unknown>
      : {};
    return [{
      id: session.id,
      source: "pi-native",
      title: typeof session.title === "string" ? session.title : "",
      ...(typeof session.projectPath === "string" ? { projectPath: session.projectPath } : {}),
      ...(typeof session.providerId === "string" ? { providerId: session.providerId } : {}),
      ...(typeof session.modelId === "string" ? { modelId: session.modelId } : {}),
      mode: "agent",
      ...(typeof session.permissionMode === "string" ? { permissionMode: session.permissionMode } : {}),
      canPrompt: capabilities.canPrompt === true,
      canStop: capabilities.canStop === true,
      ...(typeof session.readOnlyReason === "string" ? { readOnlyReason: session.readOnlyReason } : {}),
    }];
  });
  return [...desktop, ...native].sort((a, b) => b.id.localeCompare(a.id));
}

export function requireLiveWorkSession(sessions: LiveWorkSessionRecord[], sessionId: string): LiveWorkSessionRecord {
  const matches = sessions.filter((session) => session.id === sessionId);
  if (matches.length !== 1) throw codedError("LIVE_WORK_SESSION_UNAVAILABLE", "The current work session is unavailable or ambiguous.");
  return matches[0];
}

function sessionStatus(status: AgentStatus, record: LiveWorkSessionRecord): WorkSnapshot["state"] {
  if (!status.isRunning) return "idle";
  if (status.pendingToolConfirmations > 0 || record.status === "waiting_permission") return "waiting-permission";
  if (record.status === "waiting_input") return "waiting-input";
  return "running";
}

export function createLiveWorkBackendPort(input: LiveWorkBackendPortOptions): Pick<LiveWorkPort,
  "snapshot" | "observeTurnTarget" | "lookupAdmission" | "submit" | "steer" | "enqueue" | "stop" | "cancelQueued"
> {
  const requireHost = (): HostRpc => {
    const host = input.getHost();
    if (!host) throw codedError("LIVE_WORK_NOT_READY", "Local Host is unavailable.");
    return host;
  };

  return {
    async snapshot(sessionId) {
      const record = await input.requireSelectedSession(sessionId);
      if (record.source === "desktop") {
        const bridge = input.getAgentHostBridge();
        if (!bridge) throw codedError("LIVE_WORK_NOT_READY", "Agent Host is unavailable.");
        const snapshot = await bridge.agentHost.workSnapshot(sessionId);
        return {
          sessionId,
          mode: snapshot.mode,
          state: snapshot.state,
          ...(snapshot.activeTurnId ? { activeTurnId: snapshot.activeTurnId } : {}),
          queue: snapshot.queue.map(({ queueEntryId, position }) => ({ queueEntryId, position, summary: "" })),
          observedAt: Date.now(),
          source: "desktop",
          capabilities: { steer: true, queue: true, cancelQueued: true },
        };
      }
      if (record.source === "pi-native") {
        const sidecar = input.getSidecar();
        if (!sidecar) throw codedError("LIVE_WORK_NOT_READY", "Native Pi runtime is unavailable.");
        const result = await sidecar.call<{ status?: AgentStatus }>("agent.getStatus", { sessionId });
        const status = result.status;
        if (!status) throw codedError("LIVE_WORK_STATUS_UNKNOWN", "Native Pi status is unavailable.");
        return {
          sessionId,
          mode: record.mode,
          state: sessionStatus(status, record),
          ...(status.currentTurnId ? { activeTurnId: status.currentTurnId } : {}),
          queue: [],
          observedAt: Date.now(),
          source: "pi-native",
          capabilities: { steer: false, queue: false, cancelQueued: false },
        };
      }
      throw codedError("LIVE_WORK_SESSION_UNAVAILABLE", "The selected work session is unavailable.");
    },

    observeTurnTarget(sessionId) {
      const record = input.getAgentHostBridge()?.observeWorkTarget(sessionId);
      return record ?? input.observeTurnTarget(sessionId);
    },

    async lookupAdmission(request) {
      const record = await input.requireSelectedSession(request.sessionId, request.callId);
      if (record.source !== "desktop") return { kind: "unavailable", code: "LIVE_WORK_STATUS_UNKNOWN" };
      const bridge = input.getAgentHostBridge();
      if (!bridge) return { kind: "unavailable", code: "LIVE_WORK_NOT_READY" };
      const turn = bridge.lookupWorkAdmission({
        sessionId: request.sessionId,
        idempotencyKey: request.idempotencyKey,
        userMessageId: request.userMessageId,
        voiceOrigin: { callId: request.callId, operationId: request.operationId },
      });
      if (!turn) return { kind: "not-found" };
      if (turn.status === "queued") return { kind: "queued", queueEntryId: turn.id };
      if (turn.status === "completed" || turn.status === "failed" || turn.status === "interrupted" || turn.status === "canceled") {
        return { kind: "terminal", turnId: turn.id, status: turn.status };
      }
      if (turn.status === "running" || turn.status === "waiting_approval" || turn.status === "waiting_input") {
        return { kind: "running", turnId: turn.id };
      }
      return { kind: "unavailable", code: "LIVE_WORK_STATUS_UNKNOWN" };
    },

    async submit(request) {
      const scope = input.requireCallScope(request.voiceOrigin.callId, request.sessionId);
      const record = await input.requireSelectedSession(request.sessionId, request.voiceOrigin.callId);
      if (record.mode !== "agent") throw codedError("LIVE_WORK_BACKEND_UNSUPPORTED", "Live work is available only in Agent sessions.");
      if (record.source === "desktop") {
        const bridge = input.getAgentHostBridge();
        if (!bridge) throw codedError("LIVE_WORK_NOT_READY", "Agent Host is unavailable.");
        const result = await bridge.agentHost.startTurn(DESKTOP_PRINCIPAL, {
          sessionId: request.sessionId,
          expectedWorkspaceIdentity: scope.workspaceIdentity,
          idempotencyKey: request.idempotencyKey,
          input: { text: request.text, userMessageId: request.userMessageId, voiceOrigin: request.voiceOrigin },
          context: { requestId: request.idempotencyKey },
        });
        return result.turn.status === "queued"
          ? { status: "queued", queueEntryId: result.turn.id }
          : { status: "started", turnId: result.turn.id };
      }
      if (record.source === "pi-native") {
        if (record.canPrompt !== true) throw codedError("LIVE_WORK_BACKEND_UNSUPPORTED", record.readOnlyReason ?? "This Native Pi session is read-only.");
        const sidecar = input.getSidecar();
        if (!sidecar) throw codedError("LIVE_WORK_NOT_READY", "Native Pi runtime is unavailable.");
        const result = await sidecar.call<{ accepted?: unknown; turnId?: unknown }>("agent.prompt", {
          sessionId: request.sessionId,
          content: request.text,
          userMessageId: request.userMessageId,
        });
        if (result.accepted !== true || typeof result.turnId !== "string" || !result.turnId) {
          throw codedError("LIVE_WORK_ADMISSION_UNKNOWN", "Native Pi did not confirm the work admission.");
        }
        return { status: "started", turnId: result.turnId };
      }
      throw codedError("LIVE_WORK_SESSION_UNAVAILABLE", "The selected work session is unavailable.");
    },

    async steer(request) {
      const record = await input.requireSelectedSession(request.sessionId, request.voiceOrigin.callId);
      if (record.source !== "desktop") return { accepted: false };
      const bridge = input.getAgentHostBridge();
      if (!bridge) throw codedError("LIVE_WORK_NOT_READY", "Agent Host is unavailable.");
      return {
        accepted: await bridge.steerWorkSession({
          sessionId: request.sessionId,
          expectedTurnId: request.expectedTurnId,
          content: request.text,
          userMessageId: request.userMessageId,
          voiceOrigin: request.voiceOrigin,
        }),
      };
    },

    async enqueue(request) {
      const scope = input.requireCallScope(request.voiceOrigin.callId, request.sessionId);
      const record = await input.requireSelectedSession(request.sessionId, request.voiceOrigin.callId);
      if (record.source === "pi-native") throw codedError("LIVE_WORK_BACKEND_UNSUPPORTED", "Native Pi sessions do not support a Host queue.");
      if (record.source === "desktop") {
        const bridge = input.getAgentHostBridge();
        if (!bridge) throw codedError("LIVE_WORK_NOT_READY", "Agent Host is unavailable.");
        const result = await bridge.agentHost.enqueueTurn(DESKTOP_PRINCIPAL, {
          sessionId: request.sessionId,
          expectedWorkspaceIdentity: scope.workspaceIdentity,
          idempotencyKey: request.idempotencyKey,
          input: { text: request.text, userMessageId: request.userMessageId, voiceOrigin: request.voiceOrigin },
          context: { requestId: request.idempotencyKey },
        });
        return { queueEntryId: result.turn.id };
      }
      throw codedError("LIVE_WORK_SESSION_UNAVAILABLE", "The selected work session is unavailable.");
    },

    async stop(request) {
      const record = await input.requireSelectedSession(request.sessionId, request.callId);
      if (record.source === "pi-native") {
        const sidecar = input.getSidecar();
        if (!sidecar) throw codedError("LIVE_WORK_NOT_READY", "Native Pi runtime is unavailable.");
        const result = await sidecar.call<{ ok?: unknown }>("agent.abort", { sessionId: request.sessionId, turnId: request.expectedTurnId });
        return result.ok === true
          ? { status: "requested", message: "Native Pi can only interrupt immediately; the selected turn was interrupted." }
          : { status: "stale-target" };
      }
      if (record.source === "desktop") {
        const bridge = input.getAgentHostBridge();
        if (!bridge) return { status: "stale-target" };
        return bridge.stopWorkSession({ sessionId: request.sessionId, expectedTurnId: request.expectedTurnId, urgency: request.urgency });
      }
      throw codedError("LIVE_WORK_SESSION_UNAVAILABLE", "The selected work session is unavailable.");
    },

    async cancelQueued(request) {
      const record = await input.requireSelectedSession(request.sessionId, request.callId);
      if (record.source === "pi-native") return { status: "unsupported" };
      if (record.source === "desktop") {
        const bridge = input.getAgentHostBridge();
        if (!bridge) return { status: "unknown" };
        if (!bridge.queue.list(request.sessionId).some((entry) => entry.id === request.queueEntryId)) return { status: "already-delivered" };
        try {
          await bridge.queue.remove(request.queueEntryId);
          return { status: "canceled" };
        } catch { return { status: "unknown" }; }
      }
      throw codedError("LIVE_WORK_SESSION_UNAVAILABLE", "The selected work session is unavailable.");
    },
  };
}

export function statusSnapshot(input: { sessionId: string; record: LiveWorkSessionRecord; status: AgentStatus; queue?: Array<{ id: string; position: number }> }): WorkSnapshot {
  const state: WorkSnapshot["state"] = !input.status.isRunning
    ? "idle"
    : input.status.pendingToolConfirmations > 0 || input.record.status === "waiting_permission"
      ? "waiting-permission"
      : input.record.status === "waiting_input"
        ? "waiting-input"
        : "running";
  return {
    sessionId: input.sessionId,
    mode: input.record.mode,
    state,
    ...(input.status.currentTurnId ? { activeTurnId: input.status.currentTurnId } : {}),
    queue: (input.queue ?? []).map((entry) => ({ queueEntryId: entry.id, position: entry.position, summary: "" })),
    observedAt: Date.now(),
    source: input.record.source,
    capabilities: {
      steer: input.record.source === "desktop",
      queue: input.record.source !== "pi-native",
      cancelQueued: input.record.source !== "pi-native",
    },
  };
}

export function assertHostReady(host: HostRpc | null): HostRpc {
  return host ?? (() => { throw codedError("LIVE_WORK_NOT_READY", "Local Host is unavailable."); })();
}
