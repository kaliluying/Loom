# 12: Apply a guarded Edit and preserve concurrent user changes

**What to build:** An approved Turn edits an existing workspace fixture and reports conflicts instead of overwriting a changed file.

Blocked by: 11

Status: resolved
Execution: completed
Resolution: implemented-and-verified

- [x] Preserve the existing supported Edit matching and error semantics while enforcing Host ownership, capability, and path policy.
- [x] Guard the expected original content or revision so concurrent user changes produce an explicit conflict.
- [x] Identical committed retries return the original result; failures around the filesystem effect follow the Write Unknown Outcome policy.
- [x] Show success, no match, ambiguous match where supported, permission denial, cancellation, and conflict in the existing result surface.
- [x] Cover restart, retries, symlink replacement, and concurrent modification using actual temporary files.

## Comments

- 2026-10-29: Published after implementation request and test-seam confirmation.
- 2026-10-30: Implemented the guarded Python Host Edit path through existing Electron IPC and gRPC, including line-anchored and legacy edits, independent capability approval, provenance checks, durable snapshots, named registers, UTF-16 preservation, atomic replacement/removal/move, conflict and cancellation handling, idempotency, and Unknown Outcome. Focused tests 51/51, full Python Host tests 154/154, Desktop typecheck, Python Host Electron E2E, and Read Turn Electron E2E passed. No real Provider, paid API, or credentials used.
