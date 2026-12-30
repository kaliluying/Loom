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
  type ComputerUseSettingsPane,
  type ComputerUseStatus,
  DEFAULT_COMPUTER_USE_FORBIDDEN_CATEGORIES,
  IPC,
  normalizeComputerUseBundleId,
} from "@loom/shared";
import { shell } from "electron";
import type { IpcRegistrar } from "./ipc/types";
import type { LocalHostClient } from "./local-host-client.ts";

const PRIVACY_ACCESSIBILITY_URL =
  "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility";
const PRIVACY_SCREEN_CAPTURE_URL =
  "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture";

export type ComputerUseIpcDependencies = {
  registrar: IpcRegistrar;
  getClient: () => LocalHostClient | null;
  abortSessionTurn?: (sessionId: string) => Promise<{ ok: boolean; aborted: boolean }>;
  openExternal?: (url: string) => Promise<void>;
  platform?: NodeJS.Platform;
};

function requireClient(getClient: () => LocalHostClient | null): LocalHostClient {
  const client = getClient();
  if (!client) {
    throw Object.assign(new Error("Local Host client unavailable"), {
      errorCode: "helper_unavailable",
    });
  }
  return client;
}

function parseStatusInput(payload: unknown): { sessionId?: string; refresh?: boolean } {
  if (typeof payload === "string" && payload.trim()) {
    return { sessionId: payload.trim() };
  }
  if (!payload || typeof payload !== "object") {
    return {};
  }
  const record = payload as { sessionId?: unknown; refresh?: unknown };
  const input: { sessionId?: string; refresh?: boolean } = {};
  if (typeof record.sessionId === "string" && record.sessionId.trim()) {
    input.sessionId = record.sessionId.trim();
  }
  if (record.refresh === true) {
    input.refresh = true;
  }
  return input;
}

function resolveMissingSettingsPane(
  result: ComputerUseGrantResult,
): { pane: ComputerUseSettingsPane; url: string } | null {
  if (!result.accessibility) {
    return { pane: "accessibility", url: PRIVACY_ACCESSIBILITY_URL };
  }
  if (!result.screenRecording) {
    return { pane: "screenRecording", url: PRIVACY_SCREEN_CAPTURE_URL };
  }
  return null;
}

function parseGrantBundleInput(payload: unknown): ComputerUseGrantBundleInput {
  if (!payload || typeof payload !== "object") {
    throw new Error("bundleId is required");
  }
  const record = payload as {
    bundleId?: unknown;
    appName?: unknown;
    capability?: unknown;
    sessionId?: unknown;
  };
  const bundleId = normalizeComputerUseBundleId(record.bundleId);
  if (!bundleId) {
    throw new Error("bundleId is required");
  }
  const input: ComputerUseGrantBundleInput = { bundleId };
  if (typeof record.appName === "string" && record.appName.trim().length > 0) {
    input.appName = record.appName.trim();
  }
  if (
    record.capability === "computer.observe" ||
    record.capability === "computer.act" ||
    record.capability === "computer.system"
  ) {
    input.capability = record.capability;
  }
  if (typeof record.sessionId === "string" && record.sessionId.trim().length > 0) {
    input.sessionId = record.sessionId.trim();
  }
  return input;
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

/** Broadcast live Computer Use activity state to the renderer window. */
export function emitComputerUseActivity(
  sendToRenderer: (channel: string, payload: unknown) => void,
  activity: ComputerUseActivity,
): void {
  sendToRenderer(IPC.event.computerUseActivity, activity);
}

/**
 * Single authoritative registration for the four Computer Use IPC channels
 * wired directly to the Local Host's native Computer Use RPCs.
 */
export function registerComputerUseIpc({
  registrar,
  getClient,
  abortSessionTurn,
  openExternal = (url) => shell.openExternal(url),
  platform = process.platform,
}: ComputerUseIpcDependencies): void {
  registrar.handle(IPC.invoke.computerUseGetStatus, async (payload?: unknown) => {
    const input = parseStatusInput(payload);
    const status = await requireClient(getClient).executeDesktopRpc<ComputerUseStatus>(
      "computerUse.getStatus",
      {
        ...(input.sessionId ? { sessionId: input.sessionId } : {}),
        ...(input.refresh ? { refresh: true } : {}),
      },
    );
    return {
      ...status,
      forbiddenCategories:
        Array.isArray(status.forbiddenCategories) && status.forbiddenCategories.length > 0
          ? status.forbiddenCategories
          : DEFAULT_COMPUTER_USE_FORBIDDEN_CATEGORIES.map((entry) => ({
              category: entry.category,
              count: entry.count,
              examples: [...entry.examples],
            })),
    };
  });

  registrar.handle(IPC.invoke.computerUseRequestGrant, async () => {
    const result = await requireClient(getClient).executeDesktopRpc<ComputerUseGrantResult>(
      "computerUse.requestGrant",
      { openSettings: false },
    );
    if (result.error || platform !== "darwin") {
      return result;
    }
    const missing = resolveMissingSettingsPane(result);
    if (!missing || result.openedSettings) {
      return result;
    }
    try {
      await openExternal(missing.url);
      return {
        ...result,
        openedSettings: true,
        settingsPane: missing.pane,
      };
    } catch (err) {
      return {
        ...result,
        openedSettings: false,
        settingsPane: missing.pane,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  });

  registrar.handle(IPC.invoke.computerUseListApps, async () => {
    return requireClient(getClient).executeDesktopRpc<ComputerUseListAppsResult>(
      "computerUse.listApps",
      {},
    );
  });

  registrar.handle(IPC.invoke.computerUseGrantBundle, async (payload: unknown) => {
    const input = parseGrantBundleInput(payload);
    return requireClient(getClient).executeDesktopRpc<ComputerUseGrantSummary>(
      "computerUse.grantBundle",
      {
        bundleId: input.bundleId,
        capability: input.capability ?? "computer.act",
        ...(input.appName ? { appName: input.appName } : {}),
        ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      },
    );
  });

  registrar.handle(IPC.invoke.computerUseRevokeGrant, async (payload: unknown) => {
    const input = parseRevokeInput(payload);
    return requireClient(getClient).executeDesktopRpc<ComputerUseRevokeResult>(
      "computerUse.revokeGrant",
      {
        bundleId: input.bundleId,
        ...(input.capability ? { capability: input.capability } : {}),
      },
    );
  });

  registrar.handle(IPC.invoke.computerUseAbortActive, async (payload: unknown) => {
    const input = parseAbortInput(payload);
    const hostResult = await requireClient(getClient).executeDesktopRpc<ComputerUseAbortResult>(
      "computerUse.abortActive",
      {
        ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      },
    );
    let turnAborted = false;
    if (input.sessionId && abortSessionTurn) {
      const turnResult = await abortSessionTurn(input.sessionId);
      turnAborted = turnResult.aborted === true;
    }
    return { aborted: hostResult.aborted === true || turnAborted };
  });
}
