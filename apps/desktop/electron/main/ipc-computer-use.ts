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
import type { IpcRegistrar } from "./ipc/types";
import type { LocalHostClient } from "./local-host-client.ts";

export type ComputerUseIpcDependencies = {
  registrar: IpcRegistrar;
  getClient: () => LocalHostClient | null;
  abortSessionTurn?: (sessionId: string) => Promise<{ ok: boolean; aborted: boolean }>;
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
}: ComputerUseIpcDependencies): void {
  registrar.handle(IPC.invoke.computerUseGetStatus, async (sessionId?: unknown) => {
    const status = await requireClient(getClient).executeDesktopRpc<ComputerUseStatus>(
      "computerUse.getStatus",
      {
        ...(typeof sessionId === "string" && sessionId.trim()
          ? { sessionId: sessionId.trim() }
          : {}),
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

  registrar.handle(IPC.invoke.computerUseRequestGrant, async () =>
    requireClient(getClient).executeDesktopRpc<ComputerUseGrantResult>(
      "computerUse.requestGrant",
      {},
    ),
  );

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
