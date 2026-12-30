# 06: SQLite Schema v23 CAS Deduplication and FTS5 Search

Spec: [spec.md](../spec.md)
Blocked by: 02
Status: done

**What to build:** Upgrade SQLite in place to schema v23 (preserving ADR 0351 and existing `python-host/host.sqlite` paths) to cut storage and WAL write amplification 5x–8x and enable direct indexed long-Session navigation via content-addressed deduplication, slim Turn result records, a unique `(session_id, session_seq)` index on Turn messages, and SQLite FTS5 content search.

## Acceptance criteria

- [x] Schema version bumps to 23 with transactional, idempotent in-place migration paths from both v21 and v22 databases; no user data is deleted, renamed, or copied to parallel storage.
- [x] Repeated system prompts (`modelSystem`), large tool results, and binary workspace snapshots are stored once via content-addressed deduplication (SHA-256 keyed blobs or Host-managed CAS), referenced by hash from messages and snapshots.
- [x] Turn result records no longer duplicate full `messages` arrays; replay and snapshot reads reconstruct messages from canonical Turn message rows cleanly.
- [x] Turn messages carry `session_id` and monotonic `session_seq` backed by a unique `(session_id, session_seq)` index; `sessionWindow around` uses direct indexed range lookup with no temporary B-tree sort (verified via `EXPLAIN QUERY PLAN`).
- [x] Session content search uses an FTS5 virtual table replacing redundant JSON-wrapped `search_text` blobs, kept synchronized across inserts, updates, deletes, and restarts.
- [x] Upgrade tests cover existing v21/v22 fixtures, fresh v23 initialization, restart durability, mid-migration rollback/partial recovery, and significant storage/WAL reduction on synthetic workloads.

## Comments

- **Merged:** `kaliluying/loom-t06-sqlite-v23` (`bc24ff0d182aba859fda001c076bfffe145a6f11`) -> `feat/loom-100x-performance` merge commit `1339107c460d401b6816ef3f4f39a84d6359348f`.
- **Key improvements & invariants:**
  - In-place SQLite schema v23 upgrade preserving ADR 0351 (`python-host/host.sqlite`).
  - Content-addressed deduplication (`cas.ts`), slim `turns.result_json` without duplicated `messages`, unique `(session_id, session_seq)` index on `turn_messages`, and SQLite FTS5 content search.
  - `EXPLAIN QUERY PLAN` for `around` has zero `CO-ROUTINE` and zero `TEMP B-TREE`; `longSessionAround` dropped to `0.046ms`.
- **Verification:**
  - `pnpm --filter @loom/node-host build && pnpm --filter @loom/node-host test`: 151/151 passed (35.9s), including all `shell-env` and migration/CAS/FTS5 tests.
  - `node --test scripts/perf/harness.test.mjs`: 7/7 passed (1.2s).
  - `pnpm check:architecture`: passed (36 new source files, none > 800 LOC).
  - `pnpm check:type-escapes`: passed (`as unknown as: 129`, `as any: 742`).
  - `pnpm lint:biome`: passed (1273 files, 0 issues).
