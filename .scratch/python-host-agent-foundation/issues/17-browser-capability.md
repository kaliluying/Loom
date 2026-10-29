# 17: Run an authorized browser action through the Host boundary

**What to build:** A Turn opens and inspects a local browser fixture through existing browser surfaces while Host policy controls the action and its lifecycle.

Blocked by: 10, 16

Status: ready-for-agent
Execution: pending
Resolution: unresolved

- [ ] Relay only admitted operations to the existing Electron-native browser implementation; do not move native rendering into Python.
- [ ] Enforce separate browser, network, filesystem, and credential decisions, including existing URL and local-file restrictions.
- [ ] Bind operations and returned artifacts to the correct Session/project/Principal and make cancellation and navigation races observable.
- [ ] Demonstrate allow, deny, navigation failure, cancellation, project switch, and window-close cleanup with real browser rendering and a local fixture.
- [ ] Preserve existing browser interaction contracts; unrelated visual redesign and general browser feature expansion are excluded.

## Comments

- 2026-10-29: Published after implementation request and test-seam confirmation.
