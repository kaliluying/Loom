# 05: Fence stale Runtime owners across disconnect and restart

**What to build:** A running Turn can renew its lease and recover from connection loss without a stale Runtime continuing or overwriting its result.

Blocked by: 04

Status: completed
Execution: implemented and candidate-validated
Resolution: resolved

- [x] Renewal is scoped to Session, Turn, optional Task, and Runtime Generation and is relayed only by Electron Main.
- [x] A reconnect explicitly validates durable ownership; a new Runtime cannot automatically adopt the interrupted Turn.
- [x] Use controlled time to demonstrate renewal, expiry, Host restart, Runtime replacement, and rejection of late ToolCalls and result proposals.
- [x] Durable state reports interrupted or explicitly recoverable work rather than silently replaying it; token rotation remains enforced.
- [x] The client can inspect the terminal or recoverable state through Snapshot/events after each process failure.

## Completion evidence

- Python Host store tests use real temporary SQLite and controlled clocks for
  renewal, expiry, token rotation, reconnect scope, restart fencing, Runtime
  replacement, late ToolCall/result rejection, and Snapshot/event recovery.
- gRPC tests cover the new renewal/reconnect RPCs, authenticated relay,
  rotated-token rejection, interrupted GetTurn/Snapshot state, and late result
  rejection after a real Host restart.
- The shared Node scenario uses a real temporary Host process and database for
  process-boundary restart validation. No real Provider, credential, user
  Profile, or `verify:ui:*` check is used.

## Comments

- 2026-10-29: Published after implementation request and test-seam confirmation.
