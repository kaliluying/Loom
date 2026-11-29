import { contextBridge, ipcRenderer } from "electron";
import { createLiveVoicePreloadBridge } from "@pi-desktop/voice/preload";

contextBridge.exposeInMainWorld("piDesktop", createLiveVoicePreloadBridge(ipcRenderer));
