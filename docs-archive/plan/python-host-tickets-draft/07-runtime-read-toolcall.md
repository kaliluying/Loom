# 07: Execute a Runtime-requested Read through Host admission

**What to build:** An actual Agent Turn requests Read, receives Host-enforced permission denial or an approved result, and completes with the correct durable ToolCall history.

**Blocked by:** 02: Revoke Read access and inspect safe Audit Events, 05: Fence stale Runtime owners across disconnect and restart.

**Status:** Draft - pending breakdown approval and tracker configuration.

- [ ] The Runtime has a distinct logical Principal relayed by authenticated Main; an arbitrary caller-supplied Principal or Session identity grants no authority.
- [ ] Validate Turn/Task ownership and lease before tool admission; the Runtime cannot use a second direct filesystem execution path.
- [ ] Use the existing contained, bounded Read and idempotency behavior, including conflict rejection and one durable result/event for identical retries.
- [ ] Demonstrate denied Read, grant, successful Read, revocation, stale-owner refusal, and final Turn completion using the deterministic Provider fixture.
- [ ] Tool result, error, cancellation, and usage semantics remain compatible with the Runtime boundary.
