# 08: Complete a permissioned Read Turn from an isolated desktop window

**What to build:** In an isolated desktop profile, a user opens a project, starts a Session, approves a Read, sees its result, and reloads without losing committed state.

**Blocked by:** 03: Recover a slow event subscriber without losing authoritative state, 06: Queue root requests and cancel an owned Turn, 07: Execute a Runtime-requested Read through Host admission.

**Status:** Draft - pending breakdown approval and tracker configuration.

- [ ] Enter through existing Renderer/Preload/Main interfaces; Renderer neither connects directly to the Host nor opens SQLite.
- [ ] Use the existing approval and transcript surfaces with i18n; a denied or revoked grant is visible and cannot be bypassed by stale UI state.
- [ ] Render running, denied, cancelled, failed, and completed outcomes from authoritative events and Snapshot recovery.
- [ ] The representative user path runs with real internal wiring and a fixture Provider, including a reload or disconnect during the flow.
- [ ] Keep this an isolated development entry; normal installed startup and the user profile remain unchanged.
