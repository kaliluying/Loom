# 06: SQLite Schema v23 CAS Deduplication and FTS5 Search

Spec: [spec.md](../spec.md)
Blocked by: 02
Status: ready-for-agent

**What to build:** Upgrade SQLite in place to schema v23 (preserving ADR 0351 and existing `python-host/host.sqlite` paths) to cut storage and WAL write amplification 5x–8x and enable direct indexed long-Session navigation via content-addressed deduplication, slim Turn result records, a unique `(session_id, session_seq)` index on Turn messages, and SQLite FTS5 content search.

## Acceptance criteria

- [ ] Schema version bumps to 23 with transactional, idempotent in-place migration paths from both v21 and v22 databases; no user data is deleted, renamed, or copied to parallel storage.
- [ ] Repeated system prompts (`modelSystem`), large tool results, and binary workspace snapshots are stored once via content-addressed deduplication (SHA-256 keyed blobs or Host-managed CAS), referenced by hash from messages and snapshots.
- [ ] Turn result records no longer duplicate full `messages` arrays; replay and snapshot reads reconstruct messages from canonical Turn message rows cleanly.
- [ ] Turn messages carry `session_id` and monotonic `session_seq` backed by a unique `(session_id, session_seq)` index; `sessionWindow around` uses direct indexed range lookup with no temporary B-tree sort (verified via `EXPLAIN QUERY PLAN`).
- [ ] Session content search uses an FTS5 virtual table replacing redundant JSON-wrapped `search_text` blobs, kept synchronized across inserts, updates, deletes, and restarts.
- [ ] Upgrade tests cover existing v21/v22 fixtures, fresh v23 initialization, restart durability, mid-migration rollback/partial recovery, and significant storage/WAL reduction on synthetic workloads.

## Comments
