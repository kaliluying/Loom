# 20: Preserve plugin commands, panels, enable/disable, and private state

**What to build:** A user installs one fixture plugin, invokes its command, opens its panel, disables it, and restarts without losing its isolated state or leaving a process behind.

Blocked by: 19

Status: resolved
Execution: completed
Resolution: implemented-and-verified

- [x] Use existing plugin management, command, panel, and SDK contracts; preserve package validation and supported update/uninstall behavior for the fixture.
- [x] Keep Host-owned metadata and per-plugin storage isolated by identity; panel-origin or command requests cannot impersonate trusted callers.
- [x] Disable, uninstall, failed activation, panel close, and application shutdown remove owned listeners, streams, services, and processes.
- [x] Demonstrate state persistence, explicit deletion semantics, failure recovery, and denied cross-plugin access with the existing user surfaces.
- [x] Keep validation to one minimal fixture spanning these lifecycle states; distinct additional SDK surfaces require their own parity evidence before cutover.

## Comments

- 2026-10-29: Published after implementation request and test-seam confirmation.
- 2026-10-31: Implemented and verified:
  1. Added purgePluginData(pluginId) and pluginDataPath(pluginId) in apps/desktop/electron/main/plugin-runtime.ts.
  2. Wired explicit private data cleanup on plugin uninstall in apps/desktop/electron/main/ipc/plugin-ipc.ts.
  3. Added Python Host principal ceiling test in apps/python-host/tests/test_plugin_capability.py: verifies plugin and panel principals cannot resolve user credentials, execute tools directly, execute network requests, or read artifacts (2 passed).
  4. Added integration test apps/desktop/test/python-host-plugin-lifecycle.test.mjs verifying command execution, state persistence across restart, panel isolation/foreign rejection, cross-plugin state isolation, process termination on disable/dispose, explicit deletion on uninstall, and clean abort on activation failure (2 passed).
  5. Verified desktop TypeScript checks (pnpm --filter @pi-desktop/desktop typecheck).
