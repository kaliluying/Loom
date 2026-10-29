# 33: Complete a permissioned Read and recovery on Windows

**What to build:** A Windows trusted client completes grant/read/revoke/restart recovery with native path and private-state protections equivalent to the agreed Read boundary.

**Blocked by:** 01: Recover Session creation and Read approval after response loss, 02: Revoke Read access and inspect safe Audit Events, 03: Recover a slow event subscriber without losing authoritative state, 32: Prove the authenticated Windows Named Pipe control boundary.

**Status:** Draft - pending breakdown approval and tracker configuration.

- [ ] Implement Windows-native file identity and safe handle traversal checks for drive roots, UNC paths, reparse points, and replacement races without relying on Unix-only APIs.
- [ ] Protect database and runtime directories with appropriate ACLs and exclusive ownership; refuse unsafe existing state before writing.
- [ ] Preserve bounded regular-file reads, Session/project isolation, idempotency conflict behavior, audit redaction, and consistent Snapshot recovery.
- [ ] Exercise actual Windows reparse-point/race fixtures where supported, token rotation, live endpoint/database collision, interrupted shutdown, and child cleanup.
- [ ] Run the shared real-process Read scenario with platform-specific boundary regressions; do not claim shell, browser, or installer parity from this result.
