# 07: Execute a Runtime-requested Read through Host admission

**What to build:** An actual Agent Turn requests Read, receives Host-enforced permission denial or an approved result, and completes with the correct durable ToolCall history.

Blocked by: 02, 05

Status: resolved
Execution: completed
Resolution: implemented and candidate-verified

- [x] The Runtime has a distinct logical Principal relayed by authenticated Main; an arbitrary caller-supplied Principal or Session identity grants no authority.
- [x] Validate Turn/Task ownership and lease before tool admission; the Runtime cannot use a second direct filesystem execution path.
- [x] Use the existing contained, bounded Read and idempotency behavior, including conflict rejection and one durable result/event for identical retries.
- [x] Demonstrate denied Read, grant, successful Read, revocation, stale-owner refusal, and final Turn completion using the deterministic Provider fixture.
- [x] Tool result, error, cancellation, and usage semantics remain compatible with the Runtime boundary.

## Comments

- 2026-10-29: Published after implementation request and test-seam confirmation.
- 2026-10-29: Implemented the Runtime Read bridge through Main and Python gRPC. Python Host tests passed 86/86, desktop typecheck passed, and both shared Node and Electron process-boundary scenarios passed. The normal Rust Host startup path remains unchanged.
