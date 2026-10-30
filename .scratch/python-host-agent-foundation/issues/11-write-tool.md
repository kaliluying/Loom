# 11: Write one workspace file without duplicating an uncertain effect

**What to build:** A user-approved Turn writes a fixture file through the Python Host and sees a durable result, with safe behavior after response loss or interruption.

Blocked by: 08, 10

Status: resolved
Execution: completed
Resolution: implemented-and-verified

- [ ] Require a distinct write capability, valid execution ownership, path containment, and policy checks; Read approval alone is insufficient.
- [ ] Keep durable admission and idempotency records and use safe file replacement where applicable; an identical committed retry cannot write changed content again.
- [ ] Inject failure before mutation, after mutation, and before durable commit; prove a known result or an explicit Unknown Outcome, never blind replay.
- [ ] Define revocation and cancellation behavior around mutation and expose the outcome through existing tool-result UI with redacted audit records.
- [ ] Run an isolated user path plus path-race, concurrent retry, conflict, and interruption regressions; original unrelated files remain intact.

## Comments

- 2026-10-29: Published after implementation request and test-seam confirmation.
- 2026-10-30: Implemented the isolated Agent-root Write path through the
  existing Renderer/Preload/Main IPC and Python gRPC boundary. Read and Write
  use separate capabilities and permission cards. Durable reservation,
  idempotent retries, atomic replacement, path/race policy, cancellation
  boundaries, Unknown Outcome, revocation ordering, reload and Host restart
  recovery are covered by the focused Python tests and the production Electron
  Read Turn harness. See [acceptance](../evidence/ticket-11/acceptance.md).
