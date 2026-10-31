import type { AgentHostBridge } from "../agent-host-bridge";
import type { AgentSidecar } from "../agent-sidecar";
import type { HostProcess } from "../host-process";
import type { ProjectGroupHost } from "../project-group-host";
import type { PythonReadTurn } from "../python-read-turn";

/** Mutable process handles shared by the runtime adapters and lifecycle code. */
export type RuntimeState = {
  host: HostProcess | null;
  projectGroupHost?: ProjectGroupHost | null;
  pythonReadTurn?: PythonReadTurn | null;
  sidecar: AgentSidecar | null;
  agentHostBridge: AgentHostBridge | null;
};
