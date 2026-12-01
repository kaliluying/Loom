/**
 * `window.__PI_DESKTOP__`: the tiny renderer automation surface used by the
 * e2e plan runner (scripts/e2e-plan-ui).
 */
import { useAppStore, type AppState, type ToastOptions } from "../stores/app-store";

export type RendererApi = {
  setPage: (page: AppState["page"]) => void;
  refreshProviders: () => Promise<void>;
  selectSession: (id: string) => Promise<void>;
  setSettingsTab: (tab: AppState["settingsTab"]) => void;
  setThemeAttr: (theme: "light" | "dark") => void;
  clearProject: () => Promise<void>;
  showToast: (message: string, opts?: ToastOptions) => void;
};

declare global {
  interface Window {
    __PI_DESKTOP__?: RendererApi;
  }
}

export function installRendererApi(): () => void {
  const surface: RendererApi = {
    setPage: (page) => useAppStore.getState().setPage(page),
    refreshProviders: () => useAppStore.getState().refreshProviders(),
    selectSession: (id) => useAppStore.getState().selectSession(id),
    setSettingsTab: (tab) => useAppStore.getState().setSettingsTab(tab),
    setThemeAttr: (theme) => {
      document.documentElement.dataset.theme = theme;
    },
    clearProject: () => useAppStore.getState().clearProject(),
    showToast: (message, opts) => useAppStore.getState().showToast(message, opts),
  };
  window.__PI_DESKTOP__ = surface;

  return () => {
    if (window.__PI_DESKTOP__ === surface) delete window.__PI_DESKTOP__;
  };
}
