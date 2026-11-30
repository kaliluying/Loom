/** Shared public types grouped by the owning application domain. */
import type { Mode } from "./common.js";
import type { GlobalPermissionMode } from "./permissions.js";
import type { SessionThinkingLevel } from "./models.js";

export type AppVersionInfo = {
  name: string;
  version: string;
  protocolVersion: number;
  hostProtocolVersion?: number;
  hostVersion?: string;
  platform: string;
  arch: string;
};

export type HostHealth = {
  ok: boolean;
  protocolVersion: number;
  version: string;
  uptimeMs: number;
};

/** Payload of the `hostStatus` push event (backend supervision state). */
export type HostStatusEvent = {
  ok: boolean;
  component?: "host" | "sidecar";
  restarting?: boolean;
  restarted?: boolean;
  fatal?: boolean;
  /** Free text, or a status token such as `GLIBC_UNSUPPORTED` / `DB_SCHEMA_TOO_NEW`. */
  message?: string;
  /** Schema numbers behind `DB_SCHEMA_TOO_NEW`. */
  schema?: { found: number; supported: number };
  /** Set on the boot status when the build is not native to this CPU. */
  archMismatch?: { platform: string; processArch: string; machineArch: string };
};

export type OnboardingState = {
  showChecklist: boolean;
  steps: Array<{
    id: string;
    title: string;
    done: boolean;
    action?: string;
  }>;
};


export type ScheduledTaskCadence = "manual" | "hourly" | "interval" | "daily" | "weekly";
export type ScheduledTaskSchedule = {
  hour: number;
  minute: number;
  /** Legacy single day, Monday = 0. Used when weekdays is absent. */
  weekday: number;
  /** Selected days, Monday = 0. When present, must be nonempty and unique. */
  weekdays?: number[];
  /**
   * Elapsed minutes between runs of an `interval` task. That cadence requires
   * it and no other cadence reads it, so switching back to a calendar keeps
   * the value for the way back. The Host validates 5–1440 minutes.
   */
  intervalMinutes?: number;
};
export type ScheduledTaskRun = {
  id: string; taskId: string; sessionId: string | null;
  status: "running" | "completed" | "aborted" | "error";
  errorCode: string | null; startedAt: string; endedAt: string | null;
};

/** How a scheduled run relates to the task's conversations. */
export type ScheduledSessionMode = "perRun" | "reuse";

export type ScheduledTask = {
  id: string;
  title: string;
  prompt: string;
  cadence: ScheduledTaskCadence;
  mode: Mode;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
  lastRunAt?: string;
  schedule?: ScheduledTaskSchedule | null;
  nextRunAt?: string;
  workspacePath?: string;
  /** Explicit task-owned execution settings. Missing fields preserve legacy behavior. */
  permissionMode?: GlobalPermissionMode;
  thinkingLevel?: SessionThinkingLevel;
  /**
   * Whether each run opens its own conversation (`perRun`, the default) or
   * continues the conversation its previous run used (`reuse`).
   */
  sessionMode?: ScheduledSessionMode;
  providerId?: string;
  modelId?: string;
};
