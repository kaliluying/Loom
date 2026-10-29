# 06: Queue root requests and cancel an owned Turn

**What to build:** Two requests in one Session have predictable ordering, and cancelling work prevents late results from appearing as successful completion.

Blocked by: 05

Status: ready-for-agent
Execution: pending
Resolution: unresolved

- [ ] Preserve the existing supported root queue behavior with at most one active root Turn; queue admission and refusal are explicit and bounded.
- [ ] Request and cancellation retries are idempotent; define their precedence when admission, dispatch, and terminal commit race.
- [ ] Cancelling queued work prevents dispatch; cancelling active work reaches the Runtime and commits the appropriate durable outcome.
- [ ] Restart does not replay interrupted work by accident, and Session changes cannot redirect a pending cancellation.
- [ ] Exercise enqueue/start/cancel/next-request and cancellation-versus-result races through actual process boundaries with controlled synchronization.

## Comments

- 2026-10-29: Published after implementation request and test-seam confirmation.
