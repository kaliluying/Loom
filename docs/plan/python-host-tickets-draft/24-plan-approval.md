# 24: Approve a durable Plan checkpoint and execute it once

**What to build:** A user enters Plan mode, reviews a Host-written checkpoint, approves or rejects it, and observes at most one authorized execution.

**Blocked by:** 12: Apply a guarded Edit and preserve concurrent user changes, 14: Execute and cancel a supervised Shell ToolCall.

**Status:** Draft - pending breakdown approval and tracker configuration.

- [ ] Preserve existing Plan tool policy, exact checkpoint content, approval fields, permission selection, and supported timeout behavior.
- [ ] Keep checkpoint identity, content hash, approval, and execution state Host-owned; retry or reconnect cannot duplicate execution.
- [ ] Rejection, cancellation, approval-versus-start races, and startup interruption preserve the existing no-replay safety fence.
- [ ] Read-only grants cannot bypass Plan write restrictions, while explicitly permitted Shell behavior follows existing policy.
- [ ] Demonstrate submit/review/approve/execute and rejection through actual desktop surfaces with fixture tools and no paid Provider.
