# 02: Revoke Read access and inspect safe Audit Events

**What to build:** An approved Session can read a fixture, revoke that grant, and observe subsequent access denied with a durable, redacted account of each security decision.

**Blocked by:** None (can start once the existing slice is available as a shared baseline).

**Status:** Draft - pending breakdown approval and tracker configuration.

- [ ] Grant, deny, and revoke are authenticated operations with Session/project isolation and idempotent revoke semantics.
- [ ] Define the Read admission point: revocation prevents later admissions, and any admitted read follows a documented, deterministic in-flight policy.
- [ ] Audit Events record Principal, scope, decision, ToolCall identity where applicable, safe argument summary, and outcome without file contents or credentials.
- [ ] After restart, revocation and audit records remain observable through the trusted client; another Session cannot access or change them.
- [ ] Run real-process grant/read/revoke/deny coverage plus controlled revocation-race, rollback, and redaction regressions.
