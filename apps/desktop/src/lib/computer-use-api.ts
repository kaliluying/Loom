import {
  type ComputerUseAbortInput,
  type ComputerUseAbortResult,
  type ComputerUseActivity,
  type ComputerUseGrantBundleInput,
  type ComputerUseGrantResult,
  type ComputerUseGrantSummary,
  type ComputerUseListAppsResult,
  type ComputerUseRevokeInput,
  type ComputerUseRevokeResult,
  type ComputerUseStatus,
  type ComputerUseStatusInput,
  IPC,
} from "@loom/shared";

/**
 * Renderer-side client for native Computer Use IPC channels.
 * Lives outside `api.ts` so the existing hotspot stays within its LOC budget.
 */
async function invokeComputerUse<T>(channel: string, ...args: unknown[]): Promise<T> {
  if (!window.loom?.invoke) {
    throw new Error("loom preload bridge unavailable");
  }
  const result = await window.loom.invoke<T>(channel, ...args);
  if (!result.ok) {
    const error = new Error(result.error.message) as Error & {
      code?: string;
      details?: unknown;
    };
    error.code = result.error.code;
    error.details = result.error.details;
    throw error;
  }
  return result.data;
}

export type ComputerUseClient = {
  getStatus: (input?: ComputerUseStatusInput) => Promise<ComputerUseStatus>;
  requestGrant: () => Promise<ComputerUseGrantResult>;
  listApps: () => Promise<ComputerUseListAppsResult>;
  grantBundle: (input: ComputerUseGrantBundleInput) => Promise<ComputerUseGrantSummary>;
  revokeGrant: (input: ComputerUseRevokeInput) => Promise<ComputerUseRevokeResult>;
  abortActive: (input?: ComputerUseAbortInput) => Promise<ComputerUseAbortResult>;
  onActivity: (listener: (activity: ComputerUseActivity) => void) => () => void;
};

export const computerUseApi: ComputerUseClient = {
  getStatus: (input) =>
    input
      ? invokeComputerUse<ComputerUseStatus>(IPC.invoke.computerUseGetStatus, input)
      : invokeComputerUse<ComputerUseStatus>(IPC.invoke.computerUseGetStatus),
  requestGrant: () =>
    invokeComputerUse<ComputerUseGrantResult>(IPC.invoke.computerUseRequestGrant),
  listApps: () =>
    invokeComputerUse<ComputerUseListAppsResult>(IPC.invoke.computerUseListApps),
  grantBundle: (input) =>
    invokeComputerUse<ComputerUseGrantSummary>(IPC.invoke.computerUseGrantBundle, input),
  revokeGrant: (input) =>
    invokeComputerUse<ComputerUseRevokeResult>(IPC.invoke.computerUseRevokeGrant, input),
  abortActive: (input) =>
    invokeComputerUse<ComputerUseAbortResult>(
      IPC.invoke.computerUseAbortActive,
      input ?? {},
    ),
  onActivity: (listener) => {
    if (!window.loom?.on) {
      return () => undefined;
    }
    return window.loom.on(IPC.event.computerUseActivity, (payload: unknown) => {
      if (!payload || typeof payload !== "object") return;
      const candidate = payload as Partial<ComputerUseActivity>;
      if (typeof candidate.active !== "boolean" || typeof candidate.sessionId !== "string") {
        return;
      }
      listener(candidate as ComputerUseActivity);
    });
  },
};
