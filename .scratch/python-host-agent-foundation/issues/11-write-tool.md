# 11: Write one workspace file without duplicating an uncertain effect

**What to build:** A user-approved Turn writes a fixture file through the Python Host and sees a durable result, with safe behavior after response loss or interruption.

Blocked by: 08, 10

Status: ready-for-agent
Execution: pending
Resolution: unresolved

- [ ] Require a distinct write capability, valid execution ownership, path containment, and policy checks; Read approval alone is insufficient.
- [ ] Keep durable admission and idempotency records and use safe file replacement where applicable; an identical committed retry cannot write changed content again.
- [ ] Inject failure before mutation, after mutation, and before durable commit; prove a known result or an explicit Unknown Outcome, never blind replay.
- [ ] Define revocation and cancellation behavior around mutation and expose the outcome through existing tool-result UI with redacted audit records.
- [ ] Run an isolated user path plus path-race, concurrent retry, conflict, and interruption regressions; original unrelated files remain intact.

## Comments

- 2026-10-29: Published after implementation request and test-seam confirmation.
