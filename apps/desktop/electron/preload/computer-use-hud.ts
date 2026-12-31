import { contextBridge, ipcRenderer } from "electron";

export type ComputerUseHudPayload = {
  sessionId: string;
  phase: "observe" | "act";
  primaryText: string;
  secondaryText: string;
  abortLabel: string;
};

const api = {
  onUpdate: (listener: (payload: ComputerUseHudPayload) => void): (() => void) => {
    const wrapped = (_event: Electron.IpcRendererEvent, payload: unknown) => {
      if (!payload || typeof payload !== "object") return;
      listener(payload as ComputerUseHudPayload);
    };
    ipcRenderer.on("computerUseHud:update", wrapped);
    return () => {
      ipcRenderer.removeListener("computerUseHud:update", wrapped);
    };
  },
  abort: (sessionId: string): void => {
    if (typeof sessionId !== "string" || !sessionId.trim()) return;
    ipcRenderer.send("computerUseHud:abort", sessionId);
  },
};

contextBridge.exposeInMainWorld("loomCuHud", api);
