# 04: Shell Cached Login PATH and Artifact Spillover

Spec: [spec.md](../spec.md)
Blocked by: 01
Status: ready-for-agent

**What to build:** Reduce per-command shell startup overhead and database bloat in alignment with ADR 0045 and ADR 0343 by executing routine Bash ToolCalls with non-login `bash -c` using a cached per-process login-shell `PATH` snapshot, and spilling large stdout/stderr outputs into Host-managed `Artifact` references instead of embedding huge raw payloads inside idempotency records.

## Acceptance criteria

- [ ] Unix Bash ToolCalls probe the user's login shell `PATH` at most once per process (with bounded timeout, last-line extraction, stderr discarded, and graceful fallback to host `PATH`), matching ADR 0045.
- [ ] Routine Bash ToolCalls invoke `bash -c` with the cached `PATH` injected rather than spawning `bash -lc` on every command, while preserving POSIX bash semantics and Windows behavior.
- [ ] Large stdout/stderr outputs above threshold are persisted as Host-managed `Artifact` references with bounded inline previews, size, and SHA-256 hash; idempotency records store only compact metadata and references.
- [ ] Retrying the same idempotent shell request returns the original result and artifact reference identically; conflicting payloads under the same idempotency key are still rejected per ADR 0343.
- [ ] Orphaned artifact cleanup, cancellation, timeout, and existing shell tests pass, and benchmark shows lower per-call shell dispatch latency.

## Comments
