import {
  COMPUTER_USE_IPC,
  isComputerUseActTool,
  isComputerUseObserveTool,
  isComputerUseSystemTool,
  isComputerUseTool,
  type ComputerUseActivityEvent,
  type ComputerUseGrantResult,
  type ComputerUseStatus,
} from "@loom/shared";
import type { IpcRegistrar } from "./ipc/types";
import type { LocalHostClient } from "./local-host-client.ts";

export { isComputerUseTool };

export const COMPUTER_USE_TOOL_SUMMARIES: ReadonlyArray<{ name: string; description: string }> = [
  { name: "ComputerPermissions", description: "Check macOS Accessibility and Screen Recording permissions." },
  { name: "ComputerListApps", description: "List running GUI applications with bundleId and pid." },
  { name: "ComputerAppState", description: "Inspect app accessibility tree, OCR refs, and screenshot Artifact." },
  { name: "ComputerLaunchApp", description: "Launch an app in the background without stealing focus." },
  { name: "ComputerClick", description: "Click an element ref or coordinates in a granted app." },
  { name: "ComputerSecondaryClick", description: "Secondary click an element ref or coordinates in a granted app." },
  { name: "ComputerTypeText", description: "Type text into a granted app or element ref." },
  { name: "ComputerPressKey", description: "Press a key or shortcut in a granted app." },
  { name: "ComputerSetValue", description: "Set an accessibility element value in a granted app." },
  { name: "ComputerScroll", description: "Scroll within an element ref or coordinates in a granted app." },
  { name: "ComputerDrag", description: "Drag between two coordinates in a granted app." },
  { name: "ComputerGrant", description: "Request macOS permission prompts (always requires approval)." },
];

export type ComputerUseToolExecutionInput = {
  client: LocalHostClient;
  sessionId: string;
  turnId: string;
  toolCallId: string;
  toolName: string;
  args: Record<string, unknown>;
  signal: AbortSignal;
  permissionScope?: "inherit" | "ask" | "accept-edits" | "auto";
  beforeTool?: (input: {
    toolName: string;
    sessionId: string;
    turnId: string;
    toolCallId: string;
    args: Record<string, unknown>;
    signal: AbortSignal;
    permissionScope?: "inherit" | "ask" | "accept-edits" | "auto";
  }) => Promise<(() => Promise<void>) | undefined>;
  onActivity?: (event: ComputerUseActivityEvent) => void;
};

export function isNonComputerUseTool(toolName: string): boolean {
  return !isComputerUseTool(toolName);
}

export function computerUseRisk(toolName: string): "low" | "high" {
  if (isComputerUseObserveTool(toolName)) return "low";
  if (isComputerUseSystemTool(toolName)) return "high";
  return "high";
}

export async function executeComputerUseTool(
  input: ComputerUseToolExecutionInput,
): Promise<Record<string, unknown>> {
  const { client, sessionId, turnId, toolCallId, toolName, args, signal } = input;
  const isAct = isComputerUseActTool(toolName);
  const bundleId = typeof args.bundleId === "string" && args.bundleId.trim()
    ? args.bundleId.trim().toLowerCase()
    : undefined;
  const startedAt = Date.now();
  let release: (() => Promise<void>) | undefined;
  try {
    release = await input.beforeTool?.({
      toolName,
      sessionId,
      turnId,
      toolCallId,
      args,
      signal,
      ...(input.permissionScope ? { permissionScope: input.permissionScope } : {}),
    });
    if (signal.aborted) {
      throw Object.assign(new Error("TURN_CANCELLED"), { code: 9, details: "TURN_CANCELLED" });
    }
    if (isAct) {
      input.onActivity?.({
        active: true,
        sessionId,
        turnId,
        toolName,
        ...(bundleId ? { bundleId } : {}),
        startedAt,
      });
    }
    const result = await client.executeDesktopRpc<Record<string, unknown>>("computerUse.execute", {
      sessionId,
      turnId,
      toolCallId,
      toolName,
      args,
      requireBundleGrant: false,
    });
    return {
      ok: true,
      content: {
        content: [{ type: "text", text: JSON.stringify(result) }],
        ...result,
      },
    };
  } catch (error) {
    const err = error as { errorCode?: string; details?: string; code?: number; message?: string };
    const errorCode = err.errorCode || err.details || (err.code ? String(err.code) : "COMPUTER_USE_ERROR");
    const denied = errorCode === "PERMISSION_DENIED" || errorCode === "forbidden_target";
    return {
      ok: false,
      denied,
      isError: true,
      errorCode,
      content: {
        content: [{ type: "text", text: err.message || `${toolName} failed` }],
        errorCode,
        denied,
      },
    };
  } finally {
    if (isAct) {
      input.onActivity?.({
        active: false,
        sessionId,
        turnId,
        toolName,
        ...(bundleId ? { bundleId } : {}),
        startedAt,
      });
    }
    if (release) await release().catch(() => undefined);
  }
}

export type ComputerUseIpcDependencies = {
  registrar: IpcRegistrar;
  getClient: () => LocalHostClient | null;
};

export function registerComputerUseIpc(deps: ComputerUseIpcDependencies): void {
  const { registrar, getClient } = deps;
  const requireClient = (): LocalHostClient => {
    const client = getClient();
    if (!client) {
      throw Object.assign(new Error("Local Host client unavailable"), {
        errorCode: "helper_unavailable",
      });
    }
    return client;
  };

  registrar.handle(COMPUTER_USE_IPC.getStatus, async (sessionId?: unknown) =>
    requireClient().executeDesktopRpc<ComputerUseStatus>("computerUse.getStatus", {
      ...(typeof sessionId === "string" && sessionId.trim() ? { sessionId: sessionId.trim() } : {}),
    }),
  );

  registrar.handle(COMPUTER_USE_IPC.requestGrant, async () =>
    requireClient().executeDesktopRpc<ComputerUseGrantResult>("computerUse.requestGrant", {}),
  );

  registrar.handle(COMPUTER_USE_IPC.revokeGrant, async (input: unknown) => {
    const record = input && typeof input === "object" ? (input as Record<string, unknown>) : {};
    const bundleId = typeof record.bundleId === "string" ? record.bundleId.trim() : "";
    const capability = typeof record.capability === "string" ? record.capability.trim() : undefined;
    return requireClient().executeDesktopRpc<{ revoked: boolean }>("computerUse.revokeGrant", {
      bundleId,
      ...(capability ? { capability } : {}),
    });
  });

  registrar.handle(COMPUTER_USE_IPC.abortActive, async (input: unknown) => {
    const record = input && typeof input === "object" ? (input as Record<string, unknown>) : {};
    const sessionId = typeof record.sessionId === "string" ? record.sessionId.trim() : undefined;
    return requireClient().executeDesktopRpc<{ aborted: boolean }>("computerUse.abortActive", {
      ...(sessionId ? { sessionId } : {}),
    });
  });
}
