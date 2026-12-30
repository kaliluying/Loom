# 04: Shell Cached Login PATH and Artifact Spillover

Spec: [spec.md](../spec.md)
Blocked by: 01
Status: done

**What to build:** Reduce per-command shell startup overhead and database bloat in alignment with ADR 0045 and ADR 0343 by executing routine Bash ToolCalls with non-login `bash -c` using a cached per-process login-shell `PATH` snapshot, and spilling large stdout/stderr outputs into Host-managed `Artifact` references instead of embedding huge raw payloads inside idempotency records.

## Acceptance criteria

- [x] Unix Bash ToolCalls probe the user's login shell `PATH` at most once per process (with bounded timeout, last-line extraction, stderr discarded, and graceful fallback to host `PATH`), matching ADR 0045.
- [x] Routine Bash ToolCalls invoke `bash -c` with the cached `PATH` injected rather than spawning `bash -lc` on every command, while preserving POSIX bash semantics and Windows behavior.
- [x] Large stdout/stderr outputs above threshold are persisted as Host-managed `Artifact` references with bounded inline previews, size, and SHA-256 hash; idempotency records store only compact metadata and references.
- [x] Retrying the same idempotent shell request returns the original result and artifact reference identically; conflicting payloads under the same idempotency key are still rejected per ADR 0343.
- [x] Orphaned artifact cleanup, cancellation, timeout, and existing shell tests pass, and benchmark shows lower per-call shell dispatch latency.

## Comments

- **Merged:** `kaliluying/loom-t04-shell` (`fe83ae76c438f7b3e95d767c9bd81037e2320003`) -> `feat/loom-100x-performance` merge commit `cb0ca003943a39c47a7a2a58613d628f56f3b755`.
- **Key improvements & invariants:**
  - Cached login shell `PATH` probe (5s timeout, last-line extraction, stderr discarded, graceful fallback per ADR 0045): cold probe `542.869ms` vs warm dispatch `4.320ms`.
  - Shell outputs above `16 KiB` spill to Host-managed `Artifact` references with `4 KiB` inline preview, size, and SHA-256 metadata in `idempotency.result_json`; identical replay rehydrates full content and conflicting keys remain rejected per ADR 0343.
- **Verification:**
  - Worker branch reported `node-host` 129 tests and desktop bash wire 2 tests passed.
  - Integration branch: `pnpm --filter @loom/node-host build && pnpm --filter @loom/node-host test`: 130/130 passed (38.5s).
  - `node --test scripts/perf/harness.test.mjs`: 7/7 passed (1.5s).
  - `pnpm check:architecture`: passed (7 new source files, none > 800 LOC).
  - `pnpm lint:biome`: passed (1255 files, 0 issues).
