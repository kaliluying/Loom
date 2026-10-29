# 15: Use a saved Provider configuration without exposing its secret

**What to build:** A user saves a fixture Provider configuration and completes a Turn through Node using only the Provider Secret access needed for that request.

**Blocked by:** 02: Revoke Read access and inspect safe Audit Events, 04: Run and commit one no-tool Turn through the real Agent Runtime.

**Status:** Draft - pending breakdown approval and tracker configuration.

- [ ] Preserve existing supported configuration and secret-store semantics; Python Host owns durable references and authorization while Node retains model integration.
- [ ] Model Provider Secret access as a distinct capability with authenticated caller, Session/purpose scope, redacted audit, and no extension inheritance.
- [ ] Use the existing Models/settings workflow through Main; save, update, delete, and a missing secret produce observable supported outcomes.
- [ ] A deterministic local Provider fixture proves the real Runtime path and streamed/error/usage semantics without contacting a paid or production provider.
- [ ] Verify restart, cancellation, invalid configuration, and secret redaction in RPC errors, logs, events, transcripts, and artifacts.
