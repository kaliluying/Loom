import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  COMPUTER_USE_ACTIVITY_DWELL_MS,
  type ComputerUseActivityEvent,
} from "@loom/shared";
import { app, BrowserWindow, type IpcMainEvent, ipcMain, screen } from "electron";
import type { ComputerUseHudPayload } from "../preload/computer-use-hud";

const HUD_WIDTH = 420;
const HUD_HEIGHT = 52;
const HUD_TOP_MARGIN = 16;
const HUD_UPDATE_CHANNEL = "computerUseHud:update";
const HUD_ABORT_CHANNEL = "computerUseHud:abort";

type HudSessionState = {
  activity: ComputerUseActivityEvent;
  activeToolCallIds: Set<string>;
  legacyActiveCount: number;
};

export type ComputerUseHudOptions = {
  onAbort?: (sessionId: string) => void | Promise<void>;
  dwellMs?: number;
  preloadPath?: string;
  getLocale?: () => string;
  platform?: NodeJS.Platform;
  logger?: (level: "info" | "warn", message: string, data?: unknown) => void;
};

let activeHudController: ComputerUseHudController | null = null;

/** Clear the active system-level HUD (e.g. when the renderer triggers abort). */
export function clearActiveComputerUseHud(sessionId?: string): void {
  activeHudController?.clear(sessionId);
}

/** Register the active HUD controller for cross-module abort coordination. */
export function setActiveComputerUseHud(controller: ComputerUseHudController | null): void {
  activeHudController = controller;
}

function buildHudHtml(): string {
  return [
    `<!doctype html><html><head><meta charset="utf-8">`,
    `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline';">`,
    `<style>`,
    `*{box-sizing:border-box;margin:0;padding:0}`,
    `html,body{width:100%;height:100%;overflow:hidden;background:transparent;font-family:-apple-system,BlinkMacSystemFont,"SF Pro Text","PingFang SC",sans-serif;user-select:none}`,
    `.pill{display:flex;align-items:center;gap:10px;width:100%;height:100%;padding:0 10px 0 14px;border-radius:999px;background:rgba(24,24,27,.88);backdrop-filter:blur(16px);-webkit-backdrop-filter:blur(16px);border:1px solid rgba(255,255,255,.14);color:#f4f4f5}`,
    `.dot{width:8px;height:8px;border-radius:999px;flex:none;background:#22c55e;animation:pulse 1.4s ease-in-out infinite}`,
    `.pill[data-phase="observe"] .dot{background:#38bdf8}`,
    `@keyframes pulse{0%,100%{opacity:1;transform:scale(1)}50%{opacity:.45;transform:scale(.85)}}`,
    `.copy{flex:1;min-width:0;display:flex;flex-direction:column;gap:1px}`,
    `.primary{font-size:12.5px;font-weight:600;line-height:1.25;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}`,
    `.secondary{font-size:11px;color:rgba(244,244,245,.68);line-height:1.2;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}`,
    `.abort{flex:none;border:none;border-radius:999px;cursor:pointer;height:28px;padding:0 12px;background:#dc2626;color:#fff;font-size:12px;font-weight:600}`,
    `.abort:hover{background:#ef4444}.abort:active{background:#b91c1c}`,
    `</style></head><body>`,
    `<div id="pill" class="pill" data-phase="act" role="status" aria-live="polite">`,
    `<span class="dot" aria-hidden="true"></span>`,
    `<div class="copy"><div id="primary" class="primary"></div><div id="secondary" class="secondary"></div></div>`,
    `<button id="abort" class="abort" type="button"></button></div>`,
    `<script>`,
    `const pill=document.getElementById("pill"),primary=document.getElementById("primary"),secondary=document.getElementById("secondary"),abortBtn=document.getElementById("abort");`,
    `let currentSessionId="";`,
    `abortBtn.addEventListener("click",()=>{if(currentSessionId&&window.loomCuHud)window.loomCuHud.abort(currentSessionId);});`,
    `if(window.loomCuHud){window.loomCuHud.onUpdate((p)=>{currentSessionId=p.sessionId||"";pill.setAttribute("data-phase",p.phase==="observe"?"observe":"act");primary.textContent=p.primaryText||"";secondary.textContent=p.secondaryText||"";abortBtn.textContent=p.abortLabel||"Stop";});}`,
    `</script></body></html>`,
  ].join("");
}

function defaultPreloadPath(): string {
  const moduleDir = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    join(moduleDir, "../preload/computer-use-hud.cjs"),
    join(moduleDir, "../../preload/computer-use-hud.cjs"),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return candidates[0];
}

function formatHudPayload(event: ComputerUseActivityEvent, locale: string): ComputerUseHudPayload {
  const zh = locale.trim().toLowerCase().startsWith("zh");
  const phase = event.phase === "observe" ? "observe" : "act";
  const appName = event.appName || event.bundleId || (zh ? "应用" : "application");
  const toolName = event.toolName || (zh ? "操作" : "action");
  const primaryText = phase === "observe"
    ? (zh ? `正在观察 ${appName}` : `Observing ${appName}`)
    : (zh ? `正在控制 ${appName}` : `Controlling ${appName}`);
  const secondaryText = zh ? `${toolName} · 不抢占当前焦点` : `${toolName} · Focus preserved`;
  return { sessionId: event.sessionId, phase, primaryText, secondaryText, abortLabel: zh ? "中止" : "Stop" };
}

/**
 * Focus-stealth system-level floating HUD controller for Computer Use.
 * Uses a lazily-created, non-focusable, always-on-top BrowserWindow shown
 * with `showInactive()` so background automation never steals user focus.
 */
export class ComputerUseHudController {
  private readonly onAbort?: (sessionId: string) => void | Promise<void>;
  private readonly dwellMs: number;
  private readonly preloadPath: string;
  private readonly getLocale: () => string;
  private readonly platform: NodeJS.Platform;
  private readonly logger?: ComputerUseHudOptions["logger"];
  private readonly sessions = new Map<string, HudSessionState>();
  private window: BrowserWindow | null = null;
  private pageReady = false;
  private pendingPayload: ComputerUseHudPayload | null = null;
  private dwellTimer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;
  private readonly handleAbortIpc = (event: IpcMainEvent, sessionId: unknown) => {
    if (!this.window || this.window.isDestroyed()) return;
    if (event.sender.id !== this.window.webContents.id) return;
    if (typeof sessionId !== "string" || !sessionId.trim()) return;
    const trimmed = sessionId.trim();
    this.clear(trimmed);
    void Promise.resolve(this.onAbort?.(trimmed)).catch((err) => {
      this.logger?.("warn", "computer-use HUD abort failed", { error: String(err) });
    });
  };

  constructor(options: ComputerUseHudOptions = {}) {
    this.onAbort = options.onAbort;
    this.dwellMs = options.dwellMs ?? COMPUTER_USE_ACTIVITY_DWELL_MS;
    this.preloadPath = options.preloadPath ?? defaultPreloadPath();
    this.getLocale = options.getLocale ?? (() => {
      try {
        return app.getLocale();
      } catch {
        return "en";
      }
    });
    this.platform = options.platform ?? process.platform;
    this.logger = options.logger;
    ipcMain.on(HUD_ABORT_CHANNEL, this.handleAbortIpc);
  }

  /**
   * Process an authoritative `computerUse:activity` event.
   * Returns `true` when the system HUD is actively displaying the event so
   * the renderer can suppress its duplicate in-window banner.
   */
  handleActivity(event: ComputerUseActivityEvent): boolean {
    if (this.disposed || !event.sessionId) return false;

    if (event.active) {
      this.clearDwellTimer();
      let state = this.sessions.get(event.sessionId);
      if (!state) {
        state = {
          activity: { ...event, active: true },
          activeToolCallIds: new Set<string>(),
          legacyActiveCount: 0,
        };
        this.sessions.set(event.sessionId, state);
      } else {
        state.activity = {
          ...event,
          active: true,
          appName: event.appName || state.activity.appName,
          bundleId: event.bundleId || state.activity.bundleId,
        };
      }
      if (event.toolCallId) {
        state.activeToolCallIds.add(event.toolCallId);
      } else {
        state.legacyActiveCount += 1;
      }
      return this.showForEvent(state.activity);
    }

    if (event.aborted === true) {
      this.clear(event.sessionId);
      return false;
    }

    const state = this.sessions.get(event.sessionId);
    if (!state) return false;
    if (event.toolCallId) {
      state.activeToolCallIds.delete(event.toolCallId);
    } else if (state.legacyActiveCount > 0) {
      state.legacyActiveCount -= 1;
    } else {
      state.activeToolCallIds.clear();
    }
    if (event.appName) state.activity.appName = event.appName;
    if (event.bundleId) state.activity.bundleId = event.bundleId;

    if (this.hasInFlightActions()) {
      return this.isVisible();
    }

    this.scheduleDwellHide();
    return this.isVisible();
  }

  /** Immediately clear state and hide the HUD without waiting for dwell expiry. */
  clear(sessionId?: string): void {
    if (sessionId) {
      this.sessions.delete(sessionId);
    } else {
      this.sessions.clear();
    }
    if (this.hasInFlightActions()) return;
    this.clearDwellTimer();
    this.pendingPayload = null;
    this.hideWindow();
  }

  isVisible(): boolean {
    return Boolean(this.window && !this.window.isDestroyed() && this.window.isVisible());
  }

  getWindow(): BrowserWindow | null {
    return this.window && !this.window.isDestroyed() ? this.window : null;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.clearDwellTimer();
    this.sessions.clear();
    this.pendingPayload = null;
    ipcMain.removeListener(HUD_ABORT_CHANNEL, this.handleAbortIpc);
    if (this.window && !this.window.isDestroyed()) {
      this.window.destroy();
    }
    this.window = null;
    this.pageReady = false;
    if (activeHudController === this) {
      activeHudController = null;
    }
  }

  private hasInFlightActions(): boolean {
    for (const state of this.sessions.values()) {
      if (state.activeToolCallIds.size > 0 || state.legacyActiveCount > 0) {
        return true;
      }
    }
    return false;
  }

  private clearDwellTimer(): void {
    if (this.dwellTimer) {
      clearTimeout(this.dwellTimer);
      this.dwellTimer = null;
    }
  }

  private scheduleDwellHide(): void {
    this.clearDwellTimer();
    this.dwellTimer = setTimeout(() => {
      this.dwellTimer = null;
      if (this.disposed || this.hasInFlightActions()) return;
      this.sessions.clear();
      this.pendingPayload = null;
      this.hideWindow();
    }, this.dwellMs);
  }

  private ensureWindow(): BrowserWindow | null {
    if (this.window && !this.window.isDestroyed()) return this.window;
    try {
    const win = new BrowserWindow({
      width: HUD_WIDTH, height: HUD_HEIGHT, frame: false, transparent: true, alwaysOnTop: true,
      resizable: false, minimizable: false, maximizable: false, fullscreenable: false,
      skipTaskbar: true, hasShadow: false, show: false, focusable: false,
      webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, preload: this.preloadPath },
    });
      if (this.platform === "darwin") {
        win.setAlwaysOnTop(true, "floating");
        win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
      }
      win.setIgnoreMouseEvents(false);
      this.positionWindow(win);
      this.pageReady = false;
      win.webContents.once("did-finish-load", () => {
        if (this.window !== win || win.isDestroyed()) return;
        this.pageReady = true;
        if (this.pendingPayload) {
          win.webContents.send(HUD_UPDATE_CHANNEL, this.pendingPayload);
        }
      });
      win.on("closed", () => {
        if (this.window === win) {
          this.window = null;
          this.pageReady = false;
        }
      });
      const url = `data:text/html;charset=utf-8,${encodeURIComponent(buildHudHtml())}`;
      void win.loadURL(url).catch((err) => {
        this.logger?.("warn", "computer-use HUD loadURL failed", { error: String(err) });
      });
      this.window = win;
      return win;
    } catch (err) {
      this.logger?.("warn", "computer-use HUD window creation failed", { error: String(err) });
      return null;
    }
  }

  private positionWindow(win: BrowserWindow): void {
    try {
      const workArea = screen.getPrimaryDisplay().workArea;
      const x = Math.round(workArea.x + (workArea.width - HUD_WIDTH) / 2);
      const y = Math.round(workArea.y + HUD_TOP_MARGIN);
      win.setBounds({ x, y, width: HUD_WIDTH, height: HUD_HEIGHT }, false);
    } catch {
      // Best-effort positioning.
    }
  }

  private showForEvent(event: ComputerUseActivityEvent): boolean {
    const win = this.ensureWindow();
    if (!win) return false;
    this.positionWindow(win);
    const payload = formatHudPayload(event, this.getLocale());
    this.pendingPayload = payload;
    if (this.pageReady && !win.webContents.isDestroyed()) {
      win.webContents.send(HUD_UPDATE_CHANNEL, payload);
    }
    if (!win.isVisible()) {
      win.showInactive();
    }
    return true;
  }

  private hideWindow(): void {
    if (this.window && !this.window.isDestroyed() && this.window.isVisible()) {
      this.window.hide();
    }
  }
}
