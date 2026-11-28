import { browserStorage } from "./browser-storage.ts";
import { isGlobalPermissionMode, type GlobalPermissionMode } from "@pi-desktop/shared";

export const PLAN_APPROVAL_MODE_STORAGE_KEY = "pi.desktop.planApprovalMode";
export const PLAN_APPROVAL_FALLBACK_MODE: GlobalPermissionMode = "ask";

export function readPlanApprovalMode(): GlobalPermissionMode {
  const store = browserStorage();
  if (!store) return PLAN_APPROVAL_FALLBACK_MODE;
  try {
    const value = store.getItem(PLAN_APPROVAL_MODE_STORAGE_KEY);
    return isGlobalPermissionMode(value) ? value : PLAN_APPROVAL_FALLBACK_MODE;
  } catch {
    return PLAN_APPROVAL_FALLBACK_MODE;
  }
}

export function rememberPlanApprovalMode(mode: GlobalPermissionMode): void {
  const store = browserStorage();
  if (!store) return;
  try {
    store.setItem(PLAN_APPROVAL_MODE_STORAGE_KEY, mode);
  } catch {
    // A blocked or full localStorage must not prevent approval.
  }
}
