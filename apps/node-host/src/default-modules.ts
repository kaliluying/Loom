import { dirname } from "node:path";
import { registerBackgroundTasksModule } from "./background-tasks.js";
import { emitHostNotification } from "./settings-notifications.js";
import { registerCapabilityDocumentsModule } from "./capability-registration.js";
import { registerComputerUseModule } from "./computer-use.js";
import { registerCredentialsModule } from "./credentials.js";
import { registerHistoryCompactionModule } from "./history-compaction.js";
import { registerHistoryModule } from "./history-module.js";
import { registerMcpModule } from "./mcp.js";
import { registerNodeHostNetworkProxyModule } from "./network-proxy.js";
import { registerNetworkBrowserModule } from "./network-browser.js";
import { registerPlansModule } from "./plans.js";
import { registerPluginAdmissionModule } from "./plugin-admission.js";
import { PluginStore, registerPluginStoreModule } from "./plugin-store.js";
import { PluginMarket, registerPluginMarketModule } from "./plugin-market.js";
import { registerProjectGroupsModule } from "./project-groups.js";
import { registerProvidersModule } from "./providers.js";
import { registerReviewModule } from "./review-rollback.js";
import type { HostControlModule } from "./rpc-registry.js";
import { registerScheduledRunsModule } from "./scheduled-runs.js";
import { registerSessionLifecycleModule } from "./session-lifecycle.js";
import { registerSettingsNotificationsModule } from "./settings-notifications.js";
import { registerTaskCollaborationModule } from "./task-collaboration.js";
import { registerTaskLeasesModule } from "./task-leases.js";
import { registerTurnControlModule } from "./turn-control.js";
import { registerTurnDesktopModule } from "./turn-desktop.js";
import { registerTurnQueueModule } from "./turn-queue.js";
import { registerTurnsModule } from "./turns.js";
import { registerDesktopParityModule } from "./desktop-parity.js";
import { registerWorkspaceMutationModule } from "./workspace-mutations.js";
import { registerWorkspaceReadModule } from "./workspace-read.js";
import { registerWorkspaceSearchModule } from "./workspace-search.js";
import { registerWorktreesModule } from "./worktree-sync.js";

const registerPluginsModule: HostControlModule = (registry, context) => {
  const dataDir = process.env.LOOM_DATA_DIR?.trim() || dirname(dirname(context.store.dbPath));
  const builtins = process.env.LOOM_BUILTIN_PLUGINS_DIR?.trim();
  const store = new PluginStore(dataDir, builtins || undefined);
  const market = new PluginMarket(store, (method, params) => emitHostNotification(context.store, method, params));
  registerPluginStoreModule(store, (locale) => market.setLocale(locale))(registry, context);
  registerPluginMarketModule(market)(registry, context);
};

/** Domain RPC module registrars active on every default Node Host server startup. */
export const DEFAULT_HOST_CONTROL_MODULES: HostControlModule[] = [
  registerBackgroundTasksModule,
  registerDesktopParityModule,
  registerSessionLifecycleModule,
  registerProjectGroupsModule,
  registerSettingsNotificationsModule,
  registerCredentialsModule,
  registerCapabilityDocumentsModule,
  registerComputerUseModule,
  registerPluginAdmissionModule,
  registerPluginsModule,
  registerMcpModule,
  registerNodeHostNetworkProxyModule,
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
