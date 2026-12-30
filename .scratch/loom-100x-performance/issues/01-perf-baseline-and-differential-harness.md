# 01: Performance Baseline and Differential Regression Harness

Spec: [spec.md](../spec.md)
Blocked by: none
Status: ready-for-agent

**What to build:** A reproducible, zero-side-effect benchmark and differential regression harness that captures pre-change baselines and verifies external behavior equivalence for every subsequent optimization ticket across Local Host serialization, SQLite query plans, workspace search (`Glob`/`Grep`), shell spawning, cold start, long-Session navigation, concurrency, and context compaction.

## Acceptance criteria

- [ ] Harness runs against isolated temporary directories and synthetic/fixture SQLite databases without modifying user data or committing generated outputs.
- [ ] Captures structured baseline JSON metrics for: JSON serialization (ASCII and CJK payloads at 1 KB / 50 KB / 500 KB), SQLite read/write and `EXPLAIN QUERY PLAN` outputs, `Glob`/`Grep` cold and warm latencies plus stat syscall counts, shell spawn latency, Local Host cold-start readiness (reusing `bench:host-baseline`), long-Session `around` lookup latency, concurrent Event Subscription behavior, and compaction latency/budget metadata.
- [ ] Provides differential comparison helpers that assert identical external outputs (including legacy idempotency-hash equality, `isSensitivePath` filtering, symlink rejection, and shell exit/stdout/stderr semantics) between baseline and candidate implementations.
- [ ] Runs cleanly via a documented package script or test command and exits non-zero on regression assertions.
- [ ] Passes applicable package typecheck and tests with no new type escapes.

## Comments
