# 06: Queue root requests and cancel an owned Turn

**What to build:** Two requests in one Session have predictable ordering, and cancelling work prevents late results from appearing as successful completion.

Blocked by: 05

Status: resolved
Execution: completed
Resolution: implemented and candidate-verified

- [x] Preserve the existing supported root queue behavior with at most one active root Turn; queue admission and refusal are explicit and bounded.
- [x] Request and cancellation retries are idempotent; define their precedence when admission, dispatch, and terminal commit race.
- [x] Cancelling queued work prevents dispatch; cancelling active work reaches the Runtime and commits the appropriate durable outcome.
- [x] Restart does not replay interrupted work by accident, and Session changes cannot redirect a pending cancellation.
- [x] Exercise enqueue/start/cancel/next-request and cancellation-versus-result races through actual process boundaries with controlled synchronization.

## Comments

- 2026-10-29: Published after implementation request and test-seam confirmation.
- 2026-10-29: Implemented the additive queue/cancellation RPCs, SQLite state
  machine, lease fencing, Main-to-sidecar abort path, and Node/Electron
  process-boundary scenarios. Store/service tests passed 82/82; the shared
  Node and Electron scenarios passed. The first combined E2E run hit a flaky
  cleanup assertion; the isolated cleanup runner passed 2/2 on rerun.
