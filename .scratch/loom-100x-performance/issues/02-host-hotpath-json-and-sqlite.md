# 02: Local Host Hot-Path JSON and SQLite Optimization

Spec: [spec.md](../spec.md)
Blocked by: 01
Status: done

**What to build:** Eliminate wasted CPU and redundant database queries in Local Host's hot path by restricting Python-compatible canonical JSON escaping strictly to legacy idempotency-hash checks, adding a bounded LRU prepared-statement cache without descriptor-cloning row copies, fixing composite-index-defeating `OR` predicates on Turn message queries, and maintaining an in-memory monotonic `Event Revision` counter to short-circuit redundant `readEventsAfter` lookups.

## Acceptance criteria

- [x] Internal writes, reads, and display message encoding use native JSON serialization; legacy canonical sorted/ASCII-escaped JSON remains intact exclusively at legacy idempotency-hash verification boundaries and matches baseline hashes byte-for-byte in differential tests.
- [x] Local Host store caches prepared statements in a bounded LRU cache (with safe eviction and disposal on close) and removes per-row descriptor cloning on hot query paths.
- [x] Turn message lookup and upsert queries use index-friendly predicates so the composite `(turn_id, message_id)` index is fully used (confirmed via `EXPLAIN QUERY PLAN` test assertions).
- [x] `readEventsAfter` uses an in-memory monotonic `Event Revision` counter updated on committed writes so idle/caught-up callers skip redundant `SELECT MAX(revision)` queries, while still handling reconnects and restarts accurately.
- [x] Benchmark comparison shows significant speedup on 50 KB CJK JSON serialization (target ≥10x) and measurable improvement on cached SQLite list queries; existing Local Host test suites pass.

## Comments

- **Merged:** `kaliluying/loom-t02-json-sql` (`50cf8ae07d9b4720f0fc9862f29e24dcd7c30604`) -> `feat/loom-100x-performance` merge commit `2cc26b8c292f868b668527790ae016bd8790840f`.
- **Key improvements:**
  - `50KB CJK` JSON serialization: `0.565ms -> 0.023ms` (`24.6x`).
  - `findMessage`: `0.021ms -> 0.007ms`.
  - `readEventsNoop`: `0.011ms -> 0.002ms`.
- **Verification:**
  - `pnpm --filter @loom/node-host build && pnpm --filter @loom/node-host test`: 136/136 passed (40.0s).
  - `node --test scripts/perf/harness.test.mjs`: 7/7 passed (1.3s).
  - `pnpm check:architecture`: passed (17 new source files, none > 800 LOC).
  - `pnpm lint:biome`: passed (1257 files, 0 issues).
