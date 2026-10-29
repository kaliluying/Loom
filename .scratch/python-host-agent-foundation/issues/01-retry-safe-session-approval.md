# 01: Recover Session creation and Read approval after response loss

**What to build:** A trusted client can retry creating a Session or granting Read after losing the response and recover the original identities without duplicate durable state.

Blocked by: none

Status: ready-for-agent
Execution: active
Resolution: unresolved

- [ ] Identical concurrent retries and retries after Host restart return the original Session or Capability Grant.
- [ ] Idempotency comparison includes the operation, intended Session/project scope, and normalized request; conflicting reuse fails explicitly.
- [ ] A result and its lifecycle event commit together; injected persistence failure does not leave a successful partial operation.
- [ ] The shared real-process Read scenario demonstrates response loss and recovery without changing the normal Rust startup path.

## Comments

- 2026-10-29: Published after implementation request and test-seam confirmation.

- 2026-10-29: Dispatched from shared baseline `9421cc1ac881c62b0b99297bb92008e41201bbb1` to dedicated branch/worktree `codex/python-host-ticket01`. Acceptance is pending implementation, integration, and review.
