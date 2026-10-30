# 09: Run and cancel one delegated Task owned by a Turn

**What to build:** A root Turn delegates one bounded Task, receives its permitted Read result, and can cancel its child execution without creating another user Session.

Blocked by: 06, 07

Status: resolved
Execution: completed
Resolution: implemented-and-verified

- [x] Persist parent ownership and issue a Task-scoped lease tied to the Runtime Generation; child access never exceeds the permitted Session/project scope.
- [x] Show parent and child progress and terminal outcomes through existing task projections; a child result cannot commit another Turn.
- [x] Demonstrate normal completion, child failure, parent cancellation, admission-limit refusal, and stale child results after restart.
- [x] Cancellation reaches all processes owned by this delegated path and leaves no orphan execution.
- [x] Use one actual delegated Runtime with a deterministic Provider and real Host persistence; keep recursive delegation out of this ticket.

## Comments

- 2026-10-29: Published after implementation request and test-seam confirmation.
- 2026-10-30: Local acceptance closed after independent read-only review found
  no remaining Ticket 09 blocker. Real Host/Runtime and Electron Task/TaskStop,
  reload, cancellation cleanup and restart fencing evidence is recorded in
  [acceptance](../evidence/ticket-09/acceptance.md). The combined candidate was
  rerun after the Ticket 10 cancellation fix. No remote-main or PR integration
  validation is claimed; changes remain uncommitted.
