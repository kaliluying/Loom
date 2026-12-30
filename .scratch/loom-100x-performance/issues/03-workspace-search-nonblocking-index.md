# 03: Workspace Search Non-Blocking Index and Ripgrep Fast Path

Spec: [spec.md](../spec.md)
Blocked by: 01
Status: done

**What to build:** Replace blocking, stat-heavy workspace search with non-blocking indexed discovery and streaming `Grep` by eliminating comparator-internal `lstatSync` calls (Schwartzian transform), integrating the shared asynchronous incremental file index (`fs-index`), adding an asynchronous `rg` fast path with graceful fallback, and lifting the 128 KiB `Grep` scan ceiling while strictly upholding all security boundaries.

## Acceptance criteria

- [x] `Glob` sorts candidates using precomputed stat metadata (Schwartzian transform), reducing stat calls from O(N log N) to at most O(N).
- [x] `Glob` and `Grep` consume the shared asynchronous incremental file index (invalidated by watcher/git state) instead of blocking the event loop on synchronous directory walks.
- [x] `Grep` uses an asynchronous `rg` fast path when available and falls back automatically and transparently to async traversal when `rg` is unavailable or fails.
- [x] `Grep` scans beyond the previous 128 KiB hard ceiling (multi-MB streaming search) while preserving result pagination/truncation limits to keep responses bounded.
- [x] Security differential tests confirm identical enforcement of sensitive-path filtering (`isSensitivePath`), `realpath` workspace containment, symlink escape rejection, and no-follow regular file reads.
- [x] Benchmark comparison shows major improvement in `Glob` sorting/indexing and `Grep` recall; existing workspace-search and host-runtime file-index tests pass.

## Comments

- **Merged:** `kaliluying/loom-t03-search` (`084ebecbf49a19a37b22e7cb3a468c27e470d2ab`) -> `feat/loom-100x-performance` merge commit `66a2e37514cf678147e0d6fd0296c652e9b76971`.
- **Key improvements & invariants:**
  - `Glob` warm latency: `1.697ms -> 0.467ms`; synchronous stat syscalls: `825 -> 0`.
  - `Grep` streaming scan ceiling raised to `16 MiB` with `rg` fast path and automatic async traversal fallback, preserving bounded output limits.
  - Security invariants preserved: `isSensitivePath` filtering, `realpath` workspace containment, symlink escape rejection, and no-follow regular file reads.
- **Verification:**
  - `host-runtime` 73/73 passed (worker report); `pnpm --filter @loom/host-runtime... build` passed on integration branch.
  - `pnpm --filter @loom/node-host build && pnpm --filter @loom/node-host test`: 123/123 passed (41.5s).
  - `node --test scripts/perf/harness.test.mjs`: 7/7 passed (1.9s).
  - `pnpm check:architecture`: passed (5 new source files, none > 800 LOC).
  - `pnpm lint:biome`: passed (1254 files, 0 issues).
