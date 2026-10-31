# 14: Execute and cancel a supervised Shell ToolCall

**What to build:** A user-approved Turn runs a harmless fixture command, sees bounded streamed output, and cancels the complete owned process tree.

Blocked by: 08, 10

Status: resolved
Execution: completed
Resolution: implemented-and-verified

- [x] Preserve the existing selectable-shell identity, platform command behavior, timeout defaults, and explicit Shell capability policy.
- [x] Persist admission before dispatch and audit the safe command summary; Read or Write grants never imply arbitrary Shell approval.
- [x] Retry after response loss returns a known result or Unknown Outcome without automatically launching a second command.
- [x] Enforce bounded output, timeout, revocation admission policy, and TERM-to-forced-termination cleanup without leaving descendants.
- [x] Run actual temporary fixture commands covering success, nonzero exit, cancellation, timeout, repeated interruption, and Host/Runtime failure.

## Comments

- 2026-10-29: Published after implementation request and test-seam confirmation.
- 2026-10-31: Implemented execute_shell with capability checks, turn lease fencing, idempotency reservation, process group termination, stream truncation, and audit logging. Verified with 9 new tests in test_shell.py, updated test_service.py over gRPC, and wire tests in apps/desktop/test/python-host-bash.test.mjs.
