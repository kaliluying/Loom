import { registerCredentialsModule } from "./credentials.js";
import { registerCapabilityDocumentsModule } from "./capability-documents.js";
import { registerHistoryCompactionModule } from "./history-compaction.js";
import { registerHistoryModule } from "./history-module.js";
import { registerMcpModule } from "./mcp.js";
import { registerNetworkBrowserModule } from "./network-browser.js";
import { registerPlansModule } from "./plans.js";
import { registerPluginAdmissionModule } from "./plugin-admission.js";
import { registerProjectGroupsModule } from "./project-groups.js";
import { registerProvidersModule } from "./providers.js";
import { registerReviewModule } from "./review-rollback.js";
import type { HostControlModule } from "./rpc-registry.js";
import { registerSessionLifecycleModule } from "./session-lifecycle.js";
import { registerSettingsNotificationsModule } from "./settings-notifications.js";
import { registerTurnControlModule } from "./turn-control.js";
import { registerTurnDesktopModule } from "./turn-desktop.js";
import { registerTurnQueueModule } from "./turn-queue.js";
import { registerTurnsModule } from "./turns.js";
import { registerScheduledRunsModule } from "./scheduled-runs.js";
import { registerTaskCollaborationModule } from "./task-collaboration.js";
import { registerTaskLeasesModule } from "./task-leases.js";
import { registerWorktreesModule } from "./worktree-sync.js";
import { registerWorkspaceReadModule } from "./workspace-read.js";
import { registerWorkspaceSearchModule } from "./workspace-search.js";
import { registerWorkspaceMutationModule } from "./workspace-mutations.js";

/** Domain RPC module registrars active on every default Node Host server startup. */
export const DEFAULT_HOST_CONTROL_MODULES: HostControlModule[] = [
  registerSessionLifecycleModule,
  registerProjectGroupsModule,
  registerSettingsNotificationsModule,
  registerCredentialsModule,
  registerCapabilityDocumentsModule,
  registerPluginAdmissionModule,
  registerMcpModule,
  registerNetworkBrowserModule,
  registerProvidersModule,
  registerWorktreesModule,
  registerReviewModule,
  registerTurnsModule,
  registerTurnControlModule,
  registerTurnQueueModule,
  registerTurnDesktopModule,
  registerHistoryModule,
  registerHistoryCompactionModule,
  registerTaskLeasesModule,
  registerTaskCollaborationModule,
  registerPlansModule,
  registerScheduledRunsModule,
  registerWorkspaceSearchModule,
  registerWorkspaceMutationModule,
  registerWorkspaceReadModule,
];
