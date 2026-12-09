import { IPC } from "@loom/shared";

export type RendererTimingItem = {
  kind: "mark" | "span";
  name: string;
  epochMs?: number;
  startEpochMs?: number;
  endEpochMs?: number;
  durationMs?: number;
  detail?: Record<string, string | number | boolean | null>;
};

const isPluginLauncherSurface =
  typeof window !== "undefined" &&
  typeof window.location?.search === "string" &&
  new URLSearchParams(window.location.search).get("surface") === "plugin-launcher";

const pendingItems: RendererTimingItem[] = [];
let completed = false;

function nowEpochMs(): number {
  if (typeof performance !== "undefined" && typeof performance.timeOrigin === "number") {
    return performance.timeOrigin + performance.now();
  }
  return Date.now();
}

export function markRendererStartup(
  name: string,
  detail?: Record<string, string | number | boolean | null>,
): void {
  if (isPluginLauncherSurface || completed) return;
  pendingItems.push({
    kind: "mark",
    name,
    epochMs: nowEpochMs(),
    ...(detail ? { detail } : {}),
  });
}

export function startRendererStartupSpan(
  name: string,
  detail?: Record<string, string | number | boolean | null>,
): (endDetail?: Record<string, string | number | boolean | null>) => number {
  const startPerf = typeof performance !== "undefined" ? performance.now() : Date.now();
  const startEpochMs = nowEpochMs();
  let ended = false;
  return (endDetail) => {
    if (ended) return 0;
    ended = true;
    const endPerf = typeof performance !== "undefined" ? performance.now() : Date.now();
    const durationMs = Math.max(0, endPerf - startPerf);
    if (!isPluginLauncherSurface && !completed) {
      const merged =
        detail || endDetail ? { ...(detail ?? {}), ...(endDetail ?? {}) } : undefined;
      pendingItems.push({
        kind: "span",
        name,
        startEpochMs,
        endEpochMs: nowEpochMs(),
        durationMs,
        ...(merged ? { detail: merged } : {}),
      });
    }
    return durationMs;
  };
}

export function flushRendererStartupTimings(markFinal = false): void {
  if (isPluginLauncherSurface || pendingItems.length === 0) return;
  const loom = typeof window !== "undefined" ? window.loom : undefined;
  if (!loom || typeof loom.invoke !== "function") return;
  const batch = pendingItems.splice(0, pendingItems.length);
  if (markFinal) completed = true;
  void loom
    .invoke(IPC.invoke.startupTimingMark, batch)
    .catch(() => {
      // Startup timing reporting is strictly observational.
    });
}
