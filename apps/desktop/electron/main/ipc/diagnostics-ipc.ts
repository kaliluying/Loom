import { shell } from "electron";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { IPC } from "@loom/shared";
import type { BrowserWindow } from "electron";
import type { IpcRegistrar } from "./types";
import { startupProfiler, type StartupTimingInput } from "../bootstrap/startup-profiler";

export type DiagnosticsIpcDependencies = {
  registrar: IpcRegistrar;
  dataDir: string;
  stripWinLongPrefix: (path: string) => string;
  isDeveloperMode: () => boolean;
  getMainWindow: () => BrowserWindow | null;
};

function isTimingItem(value: unknown): value is StartupTimingInput {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return (
    (record.kind === "mark" || record.kind === "span") &&
    typeof record.name === "string"
  );
}

/** Register developer diagnostics and log navigation channels. */
export function registerDiagnosticsIpc({
  registrar,
  dataDir,
  stripWinLongPrefix,
  isDeveloperMode,
  getMainWindow,
}: DiagnosticsIpcDependencies): void {
  const { handle } = registrar;
  handle(IPC.invoke.logOpenFolder, async () => {
    const logs = join(dataDir, "logs");
    mkdirSync(logs, { recursive: true });
    await shell.openPath(stripWinLongPrefix(logs));
    return { ok: true, path: logs };
  });

  handle(IPC.invoke.devtoolsToggle, async (input: unknown) => {
    if (!isDeveloperMode()) throw new Error("developer mode is disabled");
    const mainWindow = getMainWindow();
    if (!mainWindow || mainWindow.isDestroyed()) {
      throw new Error("window unavailable");
    }
    const contents = mainWindow.webContents;
    const desired = (input as { open?: unknown } | null)?.open;
    const open =
      typeof desired === "boolean" ? desired : !contents.isDevToolsOpened();
    if (open) contents.openDevTools({ mode: "detach" });
    else contents.closeDevTools();
    return { open };
  });

  handle(IPC.invoke.startupTimingMark, async (input: unknown) => {
    if (Array.isArray(input)) {
      const validItems = input.slice(0, 64).filter(isTimingItem);
      const recorded = startupProfiler.recordRendererBatch(validItems);
      return { recorded };
    }
    if (isTimingItem(input)) {
      const recorded = startupProfiler.recordRendererTiming(input) ? 1 : 0;
      return { recorded };
    }
    return { recorded: 0 };
  });

  handle(IPC.invoke.startupTimingGet, async () => {
    return startupProfiler.snapshot();
  });
}
