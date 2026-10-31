# 22: Persist Session organization and history discovery

**What to build:** A user reopens, renames, searches, archives, restores, and deletes fixture Sessions using the existing supported desktop workflows.

Blocked by: 06

Status: resolved
Execution: completed
Resolution: resolved

- [x] Preserve stable Session identity, project binding, ordering, and current soft-delete or explicit deletion semantics.
- [x] Route supported history discovery and Session mutations through Main and Host, with retry safety and durable observable outcomes.
- [x] Reject wrong-project mutations and define how deletion interacts with grants, pending work, and owned artifacts.
- [x] Demonstrate organization and history discovery across restart with realistic stored fixtures and existing UI projections.
- [x] Keep active Turn mutation guarded by the existing lifecycle contract; remote-session behavior is not newly implemented here.

## Comments

- 2026-10-29: Published after implementation request and test-seam confirmation.
- 2026-10-31: Implemented Rename, Archive, Restore, Delete (trash/permanent), MoveSessionProject, and SearchSessions in HostStore, gRPC HostControl protocol and servicer, PythonHostClient, PythonReadTurn, and session IPC routing. All 7 unit tests and 21 integration tests passing.
