# 05: Fence stale Runtime owners across disconnect and restart

**What to build:** A running Turn can renew its lease and recover from connection loss without a stale Runtime continuing or overwriting its result.

Blocked by: 04

Status: ready-for-agent
Execution: pending
Resolution: unresolved

- [ ] Renewal is scoped to Session, Turn, optional Task, and Runtime Generation and is relayed only by Electron Main.
- [ ] A reconnect explicitly validates durable ownership; a new Runtime cannot automatically adopt the interrupted Turn.
- [ ] Use controlled time to demonstrate renewal, expiry, Host restart, Runtime replacement, and rejection of late ToolCalls and result proposals.
- [ ] Durable state reports interrupted or explicitly recoverable work rather than silently replaying it; token rotation remains enforced.
- [ ] The client can inspect the terminal or recoverable state through Snapshot/events after each process failure.

## Comments

- 2026-10-29: Published after implementation request and test-seam confirmation.
