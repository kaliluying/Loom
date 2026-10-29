# 09: Run and cancel one delegated Task owned by a Turn

**What to build:** A root Turn delegates one bounded Task, receives its permitted Read result, and can cancel its child execution without creating another user Session.

**Blocked by:** 06: Queue root requests and cancel an owned Turn, 07: Execute a Runtime-requested Read through Host admission.

**Status:** Draft - pending breakdown approval and tracker configuration.

- [ ] Persist parent ownership and issue a Task-scoped lease tied to the Runtime Generation; child access never exceeds the permitted Session/project scope.
- [ ] Show parent and child progress and terminal outcomes through existing task projections; a child result cannot commit another Turn.
- [ ] Demonstrate normal completion, child failure, parent cancellation, admission-limit refusal, and stale child results after restart.
- [ ] Cancellation reaches all processes owned by this delegated path and leaves no orphan execution.
- [ ] Use one actual delegated Runtime with a deterministic Provider and real Host persistence; keep recursive delegation out of this ticket.
