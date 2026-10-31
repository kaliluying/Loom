# 17: Run an authorized browser action through the Host boundary

**What to build:** A Turn opens and inspects a local browser fixture through existing browser surfaces while Host policy controls the action and its lifecycle.

Blocked by: 10, 16

Status: resolved
Execution: completed
Resolution: implemented-and-verified

- [x] Relay only admitted operations to the existing Electron-native browser implementation; do not move native rendering into Python.
- [x] Enforce separate browser, network, filesystem, and credential decisions, including existing URL and local-file restrictions.
- [x] Bind operations and returned artifacts to the correct Session/project/Principal and make cancellation and navigation races observable.
- [x] Demonstrate allow, deny, navigation failure, cancellation, project switch, and window-close cleanup with real browser rendering and a local fixture.
- [x] Preserve existing browser interaction contracts; unrelated visual redesign and general browser feature expansion are excluded.

## Comments

- 2026-10-29: Published after implementation request and test-seam confirmation.
- 2026-10-31: Implemented separate browser capability authorization and admission in Python Host and Electron Main. Added capabilities `browser.open`, `browser.inspect`, and `browser.control` with principal ceilings (`electron-main` and `agent-runtime`). Implemented gRPC RPCs `AdmitBrowserAction` and `RecordArtifact` in HostControl protocol with cloud metadata IP refusal (`169.254.169.254`), scheme filtering (`http`, `https`, `file`), workspace-relative and canonical realpath confinement for local files, turn lease validation, cancellation propagation, and redacted audit logging (`audit.browser.action` and `audit.browser.denied`). Wired `PythonHostAgent` and `PythonHostClient` to admit browser tool actions and relay only admitted operations to the Electron-native `BrowserHost`, preserving browser interaction contracts. Added Python unit tests (`test_browser_capability.py`, 4/4 passing) and Desktop integration tests (`python-host-browser.test.mjs`, all scenarios verified including allow, deny, cloud metadata rejection, outside file path denial, navigation failure, cancellation, project switch, and window-close cleanup). Verified with 203 Python tests passing, Desktop typecheck clean, and agent policy in sync.
