# 03: Recover a slow event subscriber without losing authoritative state

**What to build:** A client that disconnects or falls behind can recover the current Session state and durable decisions without exhausting Host resources.

Blocked by: none

Status: ready-for-agent
Execution: active
Resolution: unresolved

- [ ] Demonstrate catch-up larger than the current Snapshot page limit using a defined full-refresh or paginated recovery contract.
- [ ] A Snapshot and its Event Revision describe a consistent state; filtered revision gaps are valid and do not cause duplicate application.
- [ ] Bound subscription admission, per-client buffering, and event payloads; define slow-client termination and recovery explicitly.
- [ ] Terminal and permission decisions remain recoverable after overflow; disposable progress does not block unrelated clients.
- [ ] Exercise actual stream cancellation, reconnect, overflow, and Host restart with Read and grant fixtures, using deterministic synchronization.

## Comments

- 2026-10-29: Published after implementation request and test-seam confirmation.

- 2026-10-29: Dispatched from shared baseline `9421cc1ac881c62b0b99297bb92008e41201bbb1` to dedicated branch/worktree `codex/python-host-ticket03`. Acceptance is pending implementation, integration, and review.
