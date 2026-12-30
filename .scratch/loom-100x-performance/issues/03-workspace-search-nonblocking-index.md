# 03: Workspace Search Non-Blocking Index and Ripgrep Fast Path

Spec: [spec.md](../spec.md)
Blocked by: 01
Status: ready-for-agent

**What to build:** Replace blocking, stat-heavy workspace search with non-blocking indexed discovery and streaming `Grep` by eliminating comparator-internal `lstatSync` calls (Schwartzian transform), integrating the shared asynchronous incremental file index (`fs-index`), adding an asynchronous `rg` fast path with graceful fallback, and lifting the 128 KiB `Grep` scan ceiling while strictly upholding all security boundaries.

## Acceptance criteria

- [ ] `Glob` sorts candidates using precomputed stat metadata (Schwartzian transform), reducing stat calls from O(N log N) to at most O(N).
- [ ] `Glob` and `Grep` consume the shared asynchronous incremental file index (invalidated by watcher/git state) instead of blocking the event loop on synchronous directory walks.
- [ ] `Grep` uses an asynchronous `rg` fast path when available and falls back automatically and transparently to async traversal when `rg` is unavailable or fails.
- [ ] `Grep` scans beyond the previous 128 KiB hard ceiling (multi-MB streaming search) while preserving result pagination/truncation limits to keep responses bounded.
- [ ] Security differential tests confirm identical enforcement of sensitive-path filtering (`isSensitivePath`), `realpath` workspace containment, symlink escape rejection, and no-follow regular file reads.
- [ ] Benchmark comparison shows major improvement in `Glob` sorting/indexing and `Grep` recall; existing workspace-search and host-runtime file-index tests pass.

## Comments
