# 20: Preserve plugin commands, panels, enable/disable, and private state

**What to build:** A user installs one fixture plugin, invokes its command, opens its panel, disables it, and restarts without losing its isolated state or leaving a process behind.

Blocked by: 19

Status: ready-for-agent
Execution: pending
Resolution: unresolved

- [ ] Use existing plugin management, command, panel, and SDK contracts; preserve package validation and supported update/uninstall behavior for the fixture.
- [ ] Keep Host-owned metadata and per-plugin storage isolated by identity; panel-origin or command requests cannot impersonate trusted callers.
- [ ] Disable, uninstall, failed activation, panel close, and application shutdown remove owned listeners, streams, services, and processes.
- [ ] Demonstrate state persistence, explicit deletion semantics, failure recovery, and denied cross-plugin access with the existing user surfaces.
- [ ] Keep validation to one minimal fixture spanning these lifecycle states; distinct additional SDK surfaces require their own parity evidence before cutover.

## Comments

- 2026-10-29: Published after implementation request and test-seam confirmation.
