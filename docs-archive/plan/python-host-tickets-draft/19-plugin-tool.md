# 19: Invoke a third-party plugin tool without inheriting Main authority

**What to build:** An installed fixture plugin contributes one Agent tool that executes within its declared capability ceiling and returns a bounded, recoverable result.

**Blocked by:** 10: Retrieve a large Read result as an immutable Artifact, 16: Authorize outbound requests and purpose-bound credentials separately.

**Status:** Draft - pending breakdown approval and tracker configuration.

- [ ] Run untrusted plugin execution out of process with an authenticated delegated Principal; never provide the Host bootstrap token.
- [ ] Validate tool schemas and resolve declared permissions through the same Host admission and audit path used by built-in capabilities.
- [ ] Use the real Plugin SDK and Runtime path; a forged Session/Principal, undeclared credential access, or out-of-scope resource is denied.
- [ ] Demonstrate allowed invocation, refusal, plugin crash, cancellation, and Host restart with known or Unknown Outcome semantics for side effects.
- [ ] Retain supported tool contracts and prove cleanup of this plugin process; marketplace and new plugin languages are excluded.
