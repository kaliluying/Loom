# 08: Complete a permissioned Read Turn from an isolated desktop window

**What to build:** In an isolated desktop profile, a user opens a project, starts a Session, approves a Read, sees its result, and reloads without losing committed state.

Blocked by: 03, 06, 07

Status: ready-for-agent
Execution: completed
Resolution: implemented and isolated-candidate-verified

- [x] Enter through existing Renderer/Preload/Main interfaces; Renderer neither connects directly to the Host nor opens SQLite.
- [x] Use the existing approval and transcript surfaces with i18n; a denied or revoked grant is visible and cannot be bypassed by stale UI state.
- [x] Render running, denied, cancelled, failed, and completed outcomes from authoritative events and Snapshot recovery.
- [x] The representative user path runs with real internal wiring and a fixture Provider, including a reload or disconnect during the flow.
- [x] Keep this an isolated development entry; normal installed startup and the user profile remain unchanged.

## Comments

- 2026-10-29: Published after implementation request and test-seam confirmation.
- 2026-10-29: Completed the isolated existing-IPC Read Turn path and atomic Snapshot transcript recovery. Python tests 92/92; routing/wire/launch tests 11/11; renderer tests 50/50; shared accounting tests 14/14; Read Turn Electron scenarios 11/11; Project Groups and Python Host Node/Electron E2E passed. Desktop typecheck/build and configured lint passed. Three independent read-only review rounds ended with no remaining actionable findings. AI-simulated native walkthrough verified approval, completion, reload and 15-token usage breakdown. See [report](../evidence/ticket-08/REPORT.md) and [usability record](../evidence/ticket-08/USABILITY.md), including manual-runner teardown EPERM. Status remains the canonical triage value; Execution/Resolution record completion. Changes are uncommitted; no remote-main integration or installed-default switch is claimed.
