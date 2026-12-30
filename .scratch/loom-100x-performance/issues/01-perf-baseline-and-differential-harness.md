# 01: Performance Baseline and Differential Regression Harness

Spec: [spec.md](../spec.md)
Blocked by: none
Status: done

**What to build:** A reproducible, zero-side-effect benchmark and differential regression harness that captures pre-change baselines and verifies external behavior equivalence for every subsequent optimization ticket across Local Host serialization, SQLite query plans, workspace search (`Glob`/`Grep`), shell spawning, cold start, long-Session navigation, concurrency, and context compaction.

## Acceptance criteria

- [x] Harness runs against isolated temporary directories and synthetic/fixture SQLite databases without modifying user data or committing generated outputs.
- [x] Captures structured baseline JSON metrics for: JSON serialization (ASCII and CJK payloads at 1 KB / 50 KB / 500 KB), SQLite read/write and `EXPLAIN QUERY PLAN` outputs, `Glob`/`Grep` cold and warm latencies plus stat syscall counts, shell spawn latency, Local Host cold-start readiness (reusing `bench:host-baseline`), long-Session `around` lookup latency, concurrent Event Subscription behavior, and compaction latency/budget metadata.
- [x] Provides differential comparison helpers that assert identical external outputs (including legacy idempotency-hash equality, `isSensitivePath` filtering, symlink rejection, and shell exit/stdout/stderr semantics) between baseline and candidate implementations.
- [x] Runs cleanly via a documented package script or test command and exits non-zero on regression assertions.
- [x] Passes applicable package typecheck and tests with no new type escapes.

## Comments

- **Merged:** `kaliluying/loom-t01-harness` (`95e4c8e69fb9c21ec56c900f4677eca53fa1c139`) -> `feat/loom-100x-performance` merge commit `4461c4237b222c69f26f918ec3c586083d34dbf3`.
- **Pre-optimization baseline summary (Apple M6 / 12 cores / 16 GiB RAM / Node v24.22.2):**
  - JSON (`cjk_50kb`): canonical `0.473ms` (`204,959 B`) vs native `0.013ms` (`102,557 B`, `+99.8%`); `cjk_500kb`: canonical `5.4ms` vs native `0.162ms` (`+100%`).
  - SQLite (250 msgs): write median `0.033ms` (p95 `0.044ms`), `findSessionMessageRow` median `0.009ms`, `readEventsAfter` noop `0.006ms`; `around` plan uses `CO-ROUTINE (subquery-1)`, `CO-ROUTINE (subquery-3)`, `USE TEMP B-TREE FOR ORDER BY`.
  - Workspace search (250 files): `Glob` cold `8.41ms` / warm `4.773ms` (`3351` stats); `Grep` cold `6.409ms` / warm `6.092ms` (`3351` stats); `sensitivePathBlocked: true`, `symlinkEscapeRejected: true`.
  - Shell spawn (8 runs): median `3.693ms` (p95 `6.258ms`). Long-session `around` (1000 msgs): median `0.372ms` (p95 `0.427ms`).
  - Event Subscriptions (20 attempted): admitted `4`, rejected `16`.
  - Compaction budget: `autoTriggerRatio: 0.9`, `hardLimit: 183616`, `triggerTokens: 165254`, `budgetEvalMedianMs: 0.024ms`.
  - Host cold start (`bench:host-baseline`): median `161.708ms` (p95 `175.993ms`), idle RSS `111.75MiB`, RPC aggregate median `0.318ms`.
- **Integration verification:**
  - `pnpm --filter @loom/node-host... build`: passed.
  - `node --test scripts/perf/harness.test.mjs`: 7/7 passed (772.8ms).
  - `pnpm check:architecture`: passed (4 new files, none > 800 LOC).
  - `pnpm check:type-escapes`: passed (no new type escapes; unrelated auto-update to `scripts/type-escapes-allowlist.json` left uncommitted).
  - `pnpm lint:biome`: passed (1253 files checked, 0 issues).
