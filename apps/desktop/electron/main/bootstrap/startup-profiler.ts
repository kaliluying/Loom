export type StartupTimingSource = "main" | "renderer";

export type StartupDetailValue = string | number | boolean | null;
export type StartupDetail = Record<string, StartupDetailValue>;

export type StartupMark = {
  name: string;
  atMs: number;
  source: StartupTimingSource;
  detail?: StartupDetail;
};

export type StartupSpan = {
  name: string;
  startMs: number;
  endMs: number;
  durationMs: number;
  source: StartupTimingSource;
  detail?: StartupDetail;
};

export type StartupTimingInput = {
  kind: "mark" | "span";
  name: string;
  epochMs?: number;
  startEpochMs?: number;
  endEpochMs?: number;
  durationMs?: number;
  detail?: Record<string, unknown>;
};

export type StartupProfileReport = {
  processUptimeAtEntryMs: number;
  totalToReadyToShowMs: number | null;
  totalToRendererReadyMs: number | null;
  totalToSplashDoneMs: number | null;
  marks: StartupMark[];
  spans: StartupSpan[];
  meta: {
    platform: string;
    arch: string;
    isPackaged: boolean;
    nodeVersion: string;
    electronVersion: string | null;
  };
};

type Clock = {
  nowPerf: () => number;
  nowEpoch: () => number;
  uptimeMs: () => number;
};

const VALID_NAME_RE = /^[a-zA-Z0-9._:-]{1,64}$/;
const MAX_MARKS = 128;
const MAX_SPANS = 128;
const MAX_DETAIL_KEYS = 12;
const MAX_DETAIL_STRING = 120;

function roundMs(value: number): number {
  return Math.round(value * 10) / 10;
}

export function sanitizeStartupName(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return VALID_NAME_RE.test(trimmed) ? trimmed : null;
}

export function sanitizeStartupDetail(raw: unknown): StartupDetail | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const entries = Object.entries(raw as Record<string, unknown>).slice(0, MAX_DETAIL_KEYS);
  const out: StartupDetail = {};
  let count = 0;
  for (const [key, value] of entries) {
    if (!VALID_NAME_RE.test(key)) continue;
    if (typeof value === "number" && Number.isFinite(value)) {
      out[key] = roundMs(value);
      count += 1;
    } else if (typeof value === "boolean" || value === null) {
      out[key] = value;
      count += 1;
    } else if (typeof value === "string") {
      out[key] = value.slice(0, MAX_DETAIL_STRING);
      count += 1;
    }
  }
  return count > 0 ? out : undefined;
}

export class StartupProfiler {
  private readonly clock: Clock;
  private readonly originPerfMs: number;
  private readonly originEpochMs: number;
  private readonly processUptimeAtEntryMs: number;
  private readonly marks: StartupMark[] = [];
  private readonly spans: StartupSpan[] = [];
  private readonly finalizeListeners = new Set<(report: StartupProfileReport) => void>();
  private finalized = false;
  private isPackagedFlag = false;

  constructor(clock?: Partial<Clock>) {
    this.clock = {
      nowPerf: clock?.nowPerf ?? (() => performance.now()),
      nowEpoch: clock?.nowEpoch ?? (() => Date.now()),
      uptimeMs: clock?.uptimeMs ?? (() => process.uptime() * 1000),
    };
    this.originPerfMs = this.clock.nowPerf();
    this.originEpochMs = this.clock.nowEpoch();
    this.processUptimeAtEntryMs = roundMs(Math.max(0, this.clock.uptimeMs()));
  }

  private elapsedMs(): number {
    return roundMs(Math.max(0, this.clock.nowPerf() - this.originPerfMs));
  }

  mark(name: string, detail?: Record<string, unknown>): void {
    if (this.finalized || this.marks.length >= MAX_MARKS) return;
    const valid = sanitizeStartupName(name);
    if (!valid) return;
    const sanitizedDetail = sanitizeStartupDetail(detail);
    this.marks.push({
      name: valid,
      atMs: this.elapsedMs(),
      source: "main",
      ...(sanitizedDetail ? { detail: sanitizedDetail } : {}),
    });
  }

  startSpan(name: string, detail?: Record<string, unknown>): (endDetail?: Record<string, unknown>) => number {
    const startMs = this.elapsedMs();
    const valid = sanitizeStartupName(name);
    let ended = false;
    return (endDetail?: Record<string, unknown>) => {
      if (ended) return 0;
      ended = true;
      const endMs = this.elapsedMs();
      const durationMs = roundMs(Math.max(0, endMs - startMs));
      if (!this.finalized && valid && this.spans.length < MAX_SPANS) {
        const merged = sanitizeStartupDetail({
          ...(detail ?? {}),
          ...(endDetail ?? {}),
        });
        this.spans.push({
          name: valid,
          startMs,
          endMs,
          durationMs,
          source: "main",
          ...(merged ? { detail: merged } : {}),
        });
      }
      return durationMs;
    };
  }

  async span<T>(
    name: string,
    fn: () => Promise<T>,
    detail?: Record<string, unknown>,
  ): Promise<T> {
    const end = this.startSpan(name, detail);
    try {
      const value = await fn();
      end();
      return value;
    } catch (error) {
      end({ failed: true });
      throw error;
    }
  }

  spanSync<T>(
    name: string,
    fn: () => T,
    detail?: Record<string, unknown>,
  ): T {
    const end = this.startSpan(name, detail);
    try {
      const value = fn();
      end();
      return value;
    } catch (error) {
      end({ failed: true });
      throw error;
    }
  }

  recordRendererTiming(input: StartupTimingInput): boolean {
    if (this.finalized) return false;
    const valid = sanitizeStartupName(input.name);
    if (!valid) return false;
    const sanitizedDetail = sanitizeStartupDetail(input.detail);

    if (input.kind === "mark") {
      if (this.marks.length >= MAX_MARKS) return false;
      const atMs =
        typeof input.epochMs === "number" && Number.isFinite(input.epochMs)
          ? roundMs(Math.max(0, input.epochMs - this.originEpochMs))
          : this.elapsedMs();
      this.marks.push({
        name: valid,
        atMs,
        source: "renderer",
        ...(sanitizedDetail ? { detail: sanitizedDetail } : {}),
      });
      if (valid === "renderer.splashDone") {
        this.finalize();
      }
      return true;
    }

    if (input.kind === "span") {
      if (this.spans.length >= MAX_SPANS) return false;
      const endMs =
        typeof input.endEpochMs === "number" && Number.isFinite(input.endEpochMs)
          ? roundMs(Math.max(0, input.endEpochMs - this.originEpochMs))
          : this.elapsedMs();
      const durationMs =
        typeof input.durationMs === "number" && Number.isFinite(input.durationMs)
          ? roundMs(Math.max(0, input.durationMs))
          : typeof input.startEpochMs === "number" &&
              Number.isFinite(input.startEpochMs) &&
              typeof input.endEpochMs === "number" &&
              Number.isFinite(input.endEpochMs)
            ? roundMs(Math.max(0, input.endEpochMs - input.startEpochMs))
            : 0;
      const startMs =
        typeof input.startEpochMs === "number" && Number.isFinite(input.startEpochMs)
          ? roundMs(Math.max(0, input.startEpochMs - this.originEpochMs))
          : roundMs(Math.max(0, endMs - durationMs));
      this.spans.push({
        name: valid,
        startMs,
        endMs,
        durationMs,
        source: "renderer",
        ...(sanitizedDetail ? { detail: sanitizedDetail } : {}),
      });
      return true;
    }

    return false;
  }

  setIsPackaged(isPackaged: boolean): void {
    this.isPackagedFlag = isPackaged;
  }

  recordRendererBatch(items: readonly StartupTimingInput[]): number {
    let recorded = 0;
    for (const item of items) {
      if (this.recordRendererTiming(item)) recorded += 1;
    }
    return recorded;
  }

  onFinalize(listener: (report: StartupProfileReport) => void): () => void {
    if (this.finalized) {
      listener(this.snapshot());
      return () => {};
    }
    this.finalizeListeners.add(listener);
    return () => {
      this.finalizeListeners.delete(listener);
    };
  }

  isFinalized(): boolean {
    return this.finalized;
  }

  finalize(): StartupProfileReport {
    if (this.finalized) return this.snapshot();
    this.finalized = true;
    const report = this.snapshot();
    for (const listener of this.finalizeListeners) {
      try {
        listener(report);
      } catch {
        // Diagnostics listeners must never disrupt application boot.
      }
    }
    this.finalizeListeners.clear();
    return report;
  }

  snapshot(isPackaged = this.isPackagedFlag): StartupProfileReport {
    const marks = [...this.marks].sort((a, b) => a.atMs - b.atMs);
    const spans = [...this.spans].sort((a, b) => a.startMs - b.startMs);
    const findMark = (name: string): number | null =>
      marks.find((entry) => entry.name === name)?.atMs ?? null;
    return {
      processUptimeAtEntryMs: this.processUptimeAtEntryMs,
      totalToReadyToShowMs: findMark("window.readyToShow"),
      totalToRendererReadyMs: findMark("renderer.ready"),
      totalToSplashDoneMs: findMark("renderer.splashDone"),
      marks,
      spans,
      meta: {
        platform: process.platform,
        arch: process.arch,
        isPackaged,
        nodeVersion: process.versions.node,
        electronVersion: process.versions.electron ?? null,
      },
    };
  }
}

export const startupProfiler = new StartupProfiler();
