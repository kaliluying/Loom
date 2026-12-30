# 12: Persistent Isolated Shell Worker Pool

Spec: [spec.md](../spec.md)
Blocked by: 04
Status: done

**What to build:** Maintain a lightweight persistent isolated shell worker per active Session/worktree using an unambiguous framing protocol for commands, cwd tracking, stdout/stderr, and exit codes to drop routine short-command dispatch latency to sub-millisecond, automatically falling back to isolated child process groups for long-running, interactive, or high-risk commands while preserving all timeout, cancellation, permission, and cleanup contracts.

## Acceptance criteria

- [x] Each active Session/worktree lazily acquires at most one lightweight persistent shell worker initialized with the cached login `PATH` snapshot from Ticket 04.
- [x] Framing protocol uses collision-resistant delimiters to transport command boundaries, stdout/stderr streams, updated cwd, and exit status reliably even when output contains binary bytes, newlines, or missing trailing newlines.
- [x] Commands exceeding the fast-path classification (long-running, backgrounded, interactive, or high-risk patterns) or failing worker health checks automatically execute in an isolated child process group without poisoning the worker.
- [x] Timeout and abort/cancellation kill the active command cleanly, reset/recycle any tainted worker state, and never leak orphan processes or stale locks.
- [x] Workers are disposed reliably on Session close, worktree removal, idle expiry, and Host shutdown; existing shell tests, artifact spillover, idempotency replay, and conflict rejection remain green.
- [x] Benchmark confirms sub-millisecond dispatch overhead for rapid short-command chains compared to Ticket 01/04 baselines.

## Comments

- **Merged:** `kaliluying/loom-t12-shell-pool` (`b2b9e67cc86e57ac5694035b9be321930ae866f4`) -> `feat/loom-100x-performance` merge commit `d2068f237a51e8fca1a1d979e1cdcba7d8cf3a50`.
- **Key improvements & invariants:**
  - Persistent isolated shell worker pool using 192-bit sentinel framing protocol for stdout/stderr, cwd tracking, and exit codes.
  - `shellSpawn` dispatch latency dropped to `0.38ms min / 0.791ms median` (down from initial baseline `3.693ms`).
  - Automatic fallback to isolated child process groups for long-running/interactive/high-risk commands; timeout/cancellation kill and cleanup verified across Session close, worktree removal, idle expiry, and Host shutdown.
- **Verification:**
  - `pnpm --filter @loom/node-host build && pnpm --filter @loom/node-host test`: 141/141 passed (41.8s).
  - `node --test scripts/perf/harness.test.mjs`: 7/7 passed (1.2s).
  - `pnpm check:architecture`: passed (19 new source files, none > 800 LOC).
  - `pnpm lint:biome`: passed (1258 files, 0 issues).
