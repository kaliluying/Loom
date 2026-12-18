import { registerWorkspaceSearchModule } from "./workspace-search.js";
import { registerCredentialsModule } from "./credentials.js";
import { registerProjectGroupsModule } from "./project-groups.js";
import { registerProvidersModule } from "./providers.js";
import { registerReviewModule } from "./review-rollback.js";
import type { HostControlModule } from "./rpc-registry.js";
import { registerSessionLifecycleModule } from "./session-lifecycle.js";
import { registerSettingsNotificationsModule } from "./settings-notifications.js";
import { registerTurnDesktopModule } from "./turn-desktop.js";
import { registerTurnsModule } from "./turns.js";
import { registerWorktreesModule } from "./worktree-sync.js";

/** Domain RPC module registrars active on every default Node Host server startup. */
export const DEFAULT_HOST_CONTROL_MODULES: HostControlModule[] = [
  registerSessionLifecycleModule,
  registerProjectGroupsModule,
  registerSettingsNotificationsModule,
  registerCredentialsModule,
  registerProvidersModule,
  registerWorktreesModule,
  registerReviewModule,
  registerTurnsModule,
  registerTurnDesktopModule,
  registerWorkspaceSearchModule,
];
