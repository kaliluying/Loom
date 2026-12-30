# 11: Path RWLock DAG Scheduler and Adaptive Subagent Concurrency Pool

Spec: [spec.md](../spec.md)
Blocked by: 03, 09
Status: ready-for-agent

**What to build:** Amend the parallel-read-batches ADR and ADR 0062 to replace coarse tool-name serialization and the hard-coded `MAX_SUBAGENT_CONCURRENCY = 10` limit with a path-level read-write lock DAG scheduler (allowing reads, read-only `Task` delegates, disjoint edits/writes, and classified read-only shell commands to run concurrently while strictly serializing conflicting paths and preserving ordered submission) and an adaptive subagent concurrency pool driven by provider rate limits and memory watermarks.

## Acceptance criteria

- [ ] Accepted ADR amendments document the shift from mixed-batch `Task`/read serialization and fixed concurrency `10` to path-level RWLock DAG scheduling and adaptive subagent admission, preserving ADR 0342/0343 permission, lease, and ordered-submission invariants.
- [ ] Scheduler executes `Read`/`Glob`/`Grep`, read-only `Task` delegates, disjoint-path `Edit`/`Write`, and safely classified read-only shell commands concurrently, while strictly enforcing shared-read / exclusive-write ordering on overlapping paths (including canonicalized symlink targets).
- [ ] Results are prepared and committed in deterministic source order with proper abort propagation and no partial/racy prompt mutations across concurrent delegates.
- [ ] Adaptive subagent pool replaces the hard-coded cap of `10` with dynamic admission responding to provider rate-limit feedback (e.g., token bucket / 429 backoff) and memory pressure watermarks, while maintaining bounded safe upper and lower limits.
- [ ] Concurrency tests prove parallel speedup for independent paths/delegates, strict serialization for conflicting paths, graceful backpressure under simulated 429/memory pressure, and clean settlement on cancellation or delegate failure.

## Comments
