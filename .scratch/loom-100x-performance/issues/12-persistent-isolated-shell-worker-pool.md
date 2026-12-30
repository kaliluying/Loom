# 12: Persistent Isolated Shell Worker Pool

Spec: [spec.md](../spec.md)
Blocked by: 04
Status: ready-for-agent

**What to build:** Maintain a lightweight persistent isolated shell worker per active Session/worktree using an unambiguous framing protocol for commands, cwd tracking, stdout/stderr, and exit codes to drop routine short-command dispatch latency to sub-millisecond, automatically falling back to isolated child process groups for long-running, interactive, or high-risk commands while preserving all timeout, cancellation, permission, and cleanup contracts.

## Acceptance criteria

- [ ] Each active Session/worktree lazily acquires at most one lightweight persistent shell worker initialized with the cached login `PATH` snapshot from Ticket 04.
- [ ] Framing protocol uses collision-resistant delimiters to transport command boundaries, stdout/stderr streams, updated cwd, and exit status reliably even when output contains binary bytes, newlines, or missing trailing newlines.
- [ ] Commands exceeding the fast-path classification (long-running, backgrounded, interactive, or high-risk patterns) or failing worker health checks automatically execute in an isolated child process group without poisoning the worker.
- [ ] Timeout and abort/cancellation kill the active command cleanly, reset/recycle any tainted worker state, and never leak orphan processes or stale locks.
- [ ] Workers are disposed reliably on Session close, worktree removal, idle expiry, and Host shutdown; existing shell tests, artifact spillover, idempotency replay, and conflict rejection remain green.
- [ ] Benchmark confirms sub-millisecond dispatch overhead for rapid short-command chains compared to Ticket 01/04 baselines.

## Comments
