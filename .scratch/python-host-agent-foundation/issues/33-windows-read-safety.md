# 33: Complete a permissioned Read and recovery on Windows

**What to build:** A Windows trusted client completes grant/read/revoke/restart recovery with native path and private-state protections equivalent to the agreed Read boundary.

Blocked by: 01, 02, 03, 32

Status: ready-for-agent
Execution: pending
Resolution: unresolved

- [ ] Implement Windows-native file identity and safe handle traversal checks for drive roots, UNC paths, reparse points, and replacement races without relying on Unix-only APIs.
- [ ] Protect database and runtime directories with appropriate ACLs and exclusive ownership; refuse unsafe existing state before writing.
- [ ] Preserve bounded regular-file reads, Session/project isolation, idempotency conflict behavior, audit redaction, and consistent Snapshot recovery.
- [ ] Exercise actual Windows reparse-point/race fixtures where supported, token rotation, live endpoint/database collision, interrupted shutdown, and child cleanup.
- [ ] Run the shared real-process Read scenario with platform-specific boundary regressions; do not claim shell, browser, or installer parity from this result.

## Comments

- 2026-10-29: Published after implementation request and test-seam confirmation.
