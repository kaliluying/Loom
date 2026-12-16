import type { HostControlModule } from "./rpc-registry.js";
import { registerSessionLifecycleModule } from "./session-lifecycle.js";

/** Domain RPC module registrars active on every default Node Host server startup. */
export const DEFAULT_HOST_CONTROL_MODULES: HostControlModule[] = [
  registerSessionLifecycleModule,
];
