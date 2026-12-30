# 11: Path RWLock DAG Scheduler and Adaptive Subagent Concurrency Pool

Spec: [spec.md](../spec.md)
Blocked by: 03, 09
Status: done

**What to build:** Amend the parallel-read-batches ADR and ADR 0062 to replace coarse tool-name serialization and the hard-coded `MAX_SUBAGENT_CONCURRENCY = 10` limit with a path-level read-write lock DAG scheduler (allowing reads, read-only `Task` delegates, disjoint edits/writes, and classified read-only shell commands to run concurrently while strictly serializing conflicting paths and preserving ordered submission) and an adaptive subagent concurrency pool driven by provider rate limits and memory watermarks.

## Acceptance criteria

- [x] Accepted ADR amendments document the shift from mixed-batch `Task`/read serialization and fixed concurrency `10` to path-level RWLock DAG scheduling and adaptive subagent admission, preserving ADR 0342/0343 permission, lease, and ordered-submission invariants.
- [x] Scheduler executes `Read`/`Glob`/`Grep`, read-only `Task` delegates, disjoint-path `Edit`/`Write`, and safely classified read-only shell commands concurrently, while strictly enforcing shared-read / exclusive-write ordering on overlapping paths (including canonicalized symlink targets).
- [x] Results are prepared and committed in deterministic source order with proper abort propagation and no partial/racy prompt mutations across concurrent delegates.
- [x] Adaptive subagent pool replaces the hard-coded cap of `10` with dynamic admission responding to provider rate-limit feedback (e.g., token bucket / 429 backoff) and memory pressure watermarks, while maintaining bounded safe upper and lower limits.
- [x] Concurrency tests prove parallel speedup for independent paths/delegates, strict serialization for conflicting paths, graceful backpressure under simulated 429/memory pressure, and clean settlement on cancellation or delegate failure.

## Comments

- **Merged:** `kaliluying/loom-t11-dag-pool` (`c44fa8305ef9fd3056d4512186a02a450bf5112c`) -> `feat/loom-100x-performance` merge commit `3b3443457be5728d3508645cbb21512b197c1b6c`.
- **Key improvements & invariants:**
  - Amended `docs/adr/parallel-read-batches.md` and `docs/adr/0062-bounded-subagents-behind-a-task-tool.md`.
  - Upgraded `PathMutex` for hierarchical path-level RWLock DAG scheduling (symlink canonicalization, parent-child overlap serialization, and microtask FIFO race fix between `Read` and same-batch `Write`).
  - Added conservative static read-only Bash classifier (`bash-readonly-classifier.ts`).
  - Replaced fixed `MAX_SUBAGENT_CONCURRENCY = 10` gating with `AdaptiveSubagentPool` driven by AIMD 429 backoff and V8 heap/RSS memory watermarks.
- **Verification:**
  - `pnpm --filter @loom/shared build && pnpm --filter @loom/shared test`: 112 test files passed (worker report: 1308 tests).
  - `pnpm --filter @loom/agent-runtime build && pnpm --filter @loom/agent-runtime test`: 126 files / 1710 tests passed (6.77s).
  - `pnpm check:architecture`: passed (`runtime.ts` at `3418 LOC`, 47 new source files, none > 800 LOC).
  - `pnpm check:type-escapes`: passed (`as unknown as: 129`, `as any: 742`).
  - `pnpm lint:biome`: passed (1284 files, 0 issues).
