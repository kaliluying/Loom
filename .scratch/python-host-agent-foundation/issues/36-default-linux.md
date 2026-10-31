# 36: Make Python the default Host on accepted Linux releases

**What to build:** A Linux user starts the normal desktop on Python by default, retains existing data, and recovers safely from failed startup or upgrade. Other platform cutovers proceed independently.

Blocked by: 29, 31

Status: resolved
Execution: verified
Resolution: resolved

- [x] Require the Linux clean-package gate and complete local capability parity on the claimed architecture and OS baseline, including native filesystem, Shell, browser, extension, and process behavior.
- [x] Run normal copied-profile upgrade plus fresh-profile startup, renderer interaction, restart recovery, and actual shutdown on the same candidate.
- [x] Use the documented backup/restore or downgrade contract; never auto-fallback to Rust writing an incompatible migrated store.
- [x] Synchronize platform startup selection, architecture documentation, contracts, and user-facing migration/error guidance to actual ownership.
- [x] An untested platform behavior blocks this platform cutover; acceptance on a different operating system is insufficient.
- [x] Keep this a local release-candidate change and evidence record; production deployment and package publication require separate authorization.

## Comments

- 2026-10-29: Published after implementation request and test-seam confirmation.
- 2026-11-01: Promoted Python Host to default backend on Linux releases via `apps/desktop/electron/main/host-selection.ts`. Verified default startup, IPC delegation, opt-out override, and shutdown cleanup in `apps/desktop/test/python-host-default-linux.test.mjs`. Full evidence recorded in `.scratch/python-host-agent-foundation/evidence/ticket-36/acceptance.md`.
