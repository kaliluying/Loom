# 10: Tiered Observation Aging and Background Speculative Compaction

Spec: [spec.md](../spec.md)
Blocked by: 06, 09
Status: ready-for-agent

**What to build:** Amend ADR 0061 / ADR 0064 to evolve context management beyond synchronous 90%-threshold inline compaction by adding tiered observation aging (folding stale large tool outputs older than N turns into compact resumable handles), off-critical-path speculative pre-compaction starting at 70% budget with O(1) atomic swap at 90% (<5 ms), and cache-friendly stable prompt prefix ordering to raise Prompt Cache hit rates.

## Acceptance criteria

- [ ] An accepted ADR amendment documents the deliberate revision of ADR 0064 (inline-only compaction) and records invariants preserving the non-negotiable hard context limit guard and compaction lifecycle visibility.
- [ ] Large tool outputs older than the configured turn threshold are folded into compact handles containing path, content hash, bounded summary, and an on-demand reread reference backed by CAS/Artifacts; the model can retrieve full content cleanly when requested.
- [ ] Speculative background pre-compaction triggers at 70% of the context budget using an isolated abortable request, produces an immutable candidate checkpoint, and swaps atomically in O(1) (<5 ms) when reaching 90%; cancellation, Session switch, or stale revision safely discards the candidate.
- [ ] Prompt layout keeps system instructions and tool schemas in a stable prefix while moving volatile metadata after the cacheable boundary, preserving prompt cache hit behavior in unit tests.
- [ ] Tests cover aging/reread round-trips, 70% pre-compaction -> 90% O(1) swap, stale-candidate invalidation, hard-limit fallback when background work fails, and abort/shutdown disposal.

## Comments
