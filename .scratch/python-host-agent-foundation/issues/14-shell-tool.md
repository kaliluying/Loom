# 14: Execute and cancel a supervised Shell ToolCall

**What to build:** A user-approved Turn runs a harmless fixture command, sees bounded streamed output, and cancels the complete owned process tree.

Blocked by: 08, 10

Status: ready-for-agent
Execution: pending
Resolution: unresolved

- [ ] Preserve the existing selectable-shell identity, platform command behavior, timeout defaults, and explicit Shell capability policy.
- [ ] Persist admission before dispatch and audit the safe command summary; Read or Write grants never imply arbitrary Shell approval.
- [ ] Retry after response loss returns a known result or Unknown Outcome without automatically launching a second command.
- [ ] Enforce bounded output, timeout, revocation admission policy, and TERM-to-forced-termination cleanup without leaving descendants.
- [ ] Run actual temporary fixture commands covering success, nonzero exit, cancellation, timeout, repeated interruption, and Host/Runtime failure.

## Comments

- 2026-10-29: Published after implementation request and test-seam confirmation.
