import {
  DEFAULT_COMPUTER_USE_FORBIDDEN_CATEGORIES,
  IPC,
  type ComputerUseAbortInput,
  type ComputerUseAbortResult,
  type ComputerUseActivity,
  type ComputerUseGrantResult,
  type ComputerUseRevokeInput,
  type ComputerUseRevokeResult,
  type ComputerUseStatus,
} from "@loom/shared";
import type { HostProcess } from "./host-process";
import type { IpcRegistrar } from "./ipc/types";

/**
 * Injectable adapter bridging Desktop IPC handlers to the Local Host's
 * native Computer Use service. Keeping this boundary explicit lets Track CU-3
 * run cleanly before Track CU-2 lands and swap in the live host seamlessly.
 */
export type ComputerUseAdapter = {
  getStatus: () => Promise<ComputerUseStatus>;
  requestGrant: () => Promise<ComputerUseGrantResult>;
  revokeGrant: (input: ComputerUseRevokeInput) => Promise<ComputerUseRevokeResult>;
  abortActive: (input: ComputerUseAbortInput) => Promise<ComputerUseAbortResult>;
};

export type ComputerUseIpcDependencies = {
  registrar: IpcRegistrar;
  getHost: () => HostProcess | null;
  adapter?: ComputerUseAdapter;
  platform?: NodeJS.Platform;
};

/** Build safe degraded status when Local Host is unavailable or lacks CU RPCs yet. */
export function degradedComputerUseStatus(
  platform: NodeJS.Platform = process.platform,
): ComputerUseStatus {
  return {
    supported: platform === "darwin",
    platform,
    accessibility: false,
    screenRecording: false,
    helperPath: null,
    helperAvailable: false,
    grants: [],
    forbiddenCategories: DEFAULT_COMPUTER_USE_FORBIDDEN_CATEGORIES.map((entry) => ({
      category: entry.category,
      count: entry.count,
      examples: [...entry.examples],
    })),
  };
}

function isUnavailableHostError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const candidate = error as { code?: unknown; errorCode?: unknown; message?: unknown };
  const code = typeof candidate.code === "string"
    ? candidate.code
    : typeof candidate.errorCode === "string"
      ? candidate.errorCode
      : "";
  if (
    code === "METHOD_NOT_FOUND" ||
    code === "NOT_FOUND" ||
    code === "HOST_UNAVAILABLE" ||
    code === "UNIMPLEMENTED"
  ) {
    return true;
  }
  const message = typeof candidate.message === "string" ? candidate.message.toLowerCase() : "";
  return (
    message.includes("method not found") ||
    message.includes("unknown method") ||
    message.includes("host unavailable") ||
    message.includes("not implemented")
  );
}

function parseRevokeInput(payload: unknown): ComputerUseRevokeInput {
  if (!payload || typeof payload !== "object") {
    throw new Error("bundleId is required");
  }
  const record = payload as { bundleId?: unknown; capability?: unknown };
  if (typeof record.bundleId !== "string" || record.bundleId.trim().length === 0) {
    throw new Error("bundleId is required");
  }
  const input: ComputerUseRevokeInput = { bundleId: record.bundleId.trim() };
  if (typeof record.capability === "string" && record.capability.trim().length > 0) {
    input.capability = record.capability.trim();
  }
  return input;
}

function parseAbortInput(payload: unknown): ComputerUseAbortInput {
  if (!payload || typeof payload !== "object") {
    return {};
  }
  const record = payload as { sessionId?: unknown };
  if (typeof record.sessionId === "string" && record.sessionId.trim().length > 0) {
    return { sessionId: record.sessionId.trim() };
  }
  return {};
}

/**
 * Default host-backed adapter that forwards to Local Host RPC methods and
 * gracefully degrades if the host has not yet registered Computer Use handlers.
 */
export function createDefaultComputerUseAdapter({
  getHost,
  platform = process.platform,
}: {
  getHost: () => HostProcess | null;
  platform?: NodeJS.Platform;
}): ComputerUseAdapter {
  const callHost = async <T>(method: string, params?: Record<string, unknown>): Promise<T> => {
    const host = getHost();
    if (!host) {
      throw Object.assign(new Error("Local Host is unavailable"), {
        errorCode: "HOST_UNAVAILABLE",
      });
    }
    return (
      params === undefined ? host.call(method) : host.call(method, params)
    ) as Promise<T>;
  };

  return {
    getStatus: async () => {
      try {
        const result = await callHost<ComputerUseStatus>("computerUse.getStatus");
        return {
          ...result,
          forbiddenCategories:
            Array.isArray(result.forbiddenCategories) && result.forbiddenCategories.length > 0
              ? result.forbiddenCategories
              : degradedComputerUseStatus(platform).forbiddenCategories,
        };
      } catch (error) {
        if (isUnavailableHostError(error)) {
          return degradedComputerUseStatus(platform);
        }
        throw error;
      }
    },
    requestGrant: async () => {
      try {
        return await callHost<ComputerUseGrantResult>("computerUse.requestGrant");
      } catch (error) {
        if (isUnavailableHostError(error)) {
          return {
            prompted: false,
            accessibility: false,
            screenRecording: false,
          };
        }
        throw error;
      }
    },
    revokeGrant: async (input) => {
      try {
        return await callHost<ComputerUseRevokeResult>("computerUse.revokeGrant", {
          bundleId: input.bundleId,
          ...(input.capability ? { capability: input.capability } : {}),
        });
      } catch (error) {
        if (isUnavailableHostError(error)) {
          return { revoked: false };
        }
        throw error;
      }
    },
    abortActive: async (input) => {
      try {
        return await callHost<ComputerUseAbortResult>("computerUse.abortActive", {
          ...(input.sessionId ? { sessionId: input.sessionId } : {}),
        });
      } catch (error) {
        if (isUnavailableHostError(error)) {
          return { aborted: false };
        }
        throw error;
      }
    },
  };
}

/** Broadcast live Computer Use activity state to the renderer window. */
export function emitComputerUseActivity(
  sendToRenderer: (channel: string, payload: unknown) => void,
  activity: ComputerUseActivity,
): void {
  sendToRenderer(IPC.event.computerUseActivity, activity);
}

/**
 * Register the four Computer Use IPC channels specified in the shared wire
 * contract (`computerUse:getStatus`, `computerUse:requestGrant`,
 * `computerUse:revokeGrant`, `computerUse:abortActive`).
 */
export function registerComputerUseIpc({
  registrar,
  getHost,
  adapter,
  platform = process.platform,
}: ComputerUseIpcDependencies): void {
  const activeAdapter =
    adapter ?? createDefaultComputerUseAdapter({ getHost, platform });

  registrar.handle(IPC.invoke.computerUseGetStatus, () =>
    activeAdapter.getStatus(),
  );
  registrar.handle(IPC.invoke.computerUseRequestGrant, () =>
    activeAdapter.requestGrant(),
  );
  registrar.handle(IPC.invoke.computerUseRevokeGrant, (payload: unknown) =>
    activeAdapter.revokeGrant(parseRevokeInput(payload)),
  );
  registrar.handle(IPC.invoke.computerUseAbortActive, (payload: unknown) =>
    activeAdapter.abortActive(parseAbortInput(payload)),
  );
}
