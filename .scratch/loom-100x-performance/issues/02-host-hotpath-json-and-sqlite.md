# 02: Local Host Hot-Path JSON and SQLite Optimization

Spec: [spec.md](../spec.md)
Blocked by: 01
Status: ready-for-agent

**What to build:** Eliminate wasted CPU and redundant database queries in Local Host's hot path by restricting Python-compatible canonical JSON escaping strictly to legacy idempotency-hash checks, adding a bounded LRU prepared-statement cache without descriptor-cloning row copies, fixing composite-index-defeating `OR` predicates on Turn message queries, and maintaining an in-memory monotonic `Event Revision` counter to short-circuit redundant `readEventsAfter` lookups.

## Acceptance criteria

- [ ] Internal writes, reads, and display message encoding use native JSON serialization; legacy canonical sorted/ASCII-escaped JSON remains intact exclusively at legacy idempotency-hash verification boundaries and matches baseline hashes byte-for-byte in differential tests.
- [ ] Local Host store caches prepared statements in a bounded LRU cache (with safe eviction and disposal on close) and removes per-row descriptor cloning on hot query paths.
- [ ] Turn message lookup and upsert queries use index-friendly predicates so the composite `(turn_id, message_id)` index is fully used (confirmed via `EXPLAIN QUERY PLAN` test assertions).
- [ ] `readEventsAfter` uses an in-memory monotonic `Event Revision` counter updated on committed writes so idle/caught-up callers skip redundant `SELECT MAX(revision)` queries, while still handling reconnects and restarts accurately.
- [ ] Benchmark comparison shows significant speedup on 50 KB CJK JSON serialization (target ≥10x) and measurable improvement on cached SQLite list queries; existing Local Host test suites pass.

## Comments
