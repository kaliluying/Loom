import type { HostControlModule } from "./rpc-registry.js";
import { registerSettingsNotificationsModule } from "./settings-notifications.js";

/** Domain RPC module registrars active on every default Node Host server startup. */
export const DEFAULT_HOST_CONTROL_MODULES: HostControlModule[] = [
  registerSettingsNotificationsModule,
];
