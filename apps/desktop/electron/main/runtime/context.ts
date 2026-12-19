import type { AgentHostBridge } from "../agent-host-bridge";
import type { AgentSidecar } from "../agent-sidecar";
import type { HostProcess } from "../host-process";
import type { ProjectGroupHost } from "../project-group-host";
import type { HostAgentTurn } from "../host-agent-turn";

/** Mutable process handles shared by the runtime adapters and lifecycle code. */
export type RuntimeState = {
  host: HostProcess | null;
  projectGroupHost?: ProjectGroupHost | null;
  hostAgentTurn?: HostAgentTurn | null;
  sidecar: AgentSidecar | null;
  agentHostBridge: AgentHostBridge | null;
};
