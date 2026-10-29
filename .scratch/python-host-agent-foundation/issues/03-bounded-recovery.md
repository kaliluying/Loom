# 03: Recover a slow event subscriber without losing authoritative state

**What to build:** A client that disconnects or falls behind can recover the current Session state and durable decisions without exhausting Host resources.

Blocked by: none

Status: resolved
Execution: active
Resolution: resolved

- [x] Demonstrate catch-up larger than the current Snapshot page limit using a defined full-refresh or paginated recovery contract.
- [x] A Snapshot and its Event Revision describe a consistent state; filtered revision gaps are valid and do not cause duplicate application.
- [x] Bound subscription admission, per-client buffering, and event payloads; define slow-client termination and recovery explicitly.
- [x] Terminal and permission decisions remain recoverable after overflow; disposable progress does not block unrelated clients.
- [x] Exercise actual stream cancellation, reconnect, overflow, and Host restart with Read and grant fixtures, using deterministic synchronization.

## Comments

- 2026-10-29: Published after implementation request and test-seam confirmation.

- 2026-10-29: Dispatched from shared baseline `9421cc1ac881c62b0b99297bb92008e41201bbb1` to dedicated branch/worktree `codex/python-host-ticket03`. Acceptance is pending implementation, integration, and review.

- 2026-10-29: Resolved on integration branch `codex/python-host-integration` at `9353343`. Evidence: `apps/python-host/.venv/bin/python -m pytest -q` passed with 58 tests, including multi-page Snapshot recovery, filtered revision handling, overflow, restart, cancellation, and subscription bounds; `pnpm test:e2e:python-host` passed the real-process recovery and cleanup scenarios; `pnpm test:e2e:python-host-electron` passed the Electron Main -> Python Host boundary.
