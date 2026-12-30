# 10: Tiered Observation Aging and Background Speculative Compaction

Spec: [spec.md](../spec.md)
Blocked by: 06, 09
Status: done

**What to build:** Amend ADR 0061 / ADR 0064 to evolve context management beyond synchronous 90%-threshold inline compaction by adding tiered observation aging (folding stale large tool outputs older than N turns into compact resumable handles), off-critical-path speculative pre-compaction starting at 70% budget with O(1) atomic swap at 90% (<5 ms), and cache-friendly stable prompt prefix ordering to raise Prompt Cache hit rates.

## Acceptance criteria

- [x] An accepted ADR amendment documents the deliberate revision of ADR 0064 (inline-only compaction) and records invariants preserving the non-negotiable hard context limit guard and compaction lifecycle visibility.
- [x] Large tool outputs older than the configured turn threshold are folded into compact handles containing path, content hash, bounded summary, and an on-demand reread reference backed by CAS/Artifacts; the model can retrieve full content cleanly when requested.
- [x] Speculative background pre-compaction triggers at 70% of the context budget using an isolated abortable request, produces an immutable candidate checkpoint, and swaps atomically in O(1) (<5 ms) when reaching 90%; cancellation, Session switch, or stale revision safely discards the candidate.
- [x] Prompt layout keeps system instructions and tool schemas in a stable prefix while moving volatile metadata after the cacheable boundary, preserving prompt cache hit behavior in unit tests.
- [x] Tests cover aging/reread round-trips, 70% pre-compaction -> 90% O(1) swap, stale-candidate invalidation, hard-limit fallback when background work fails, and abort/shutdown disposal.

## Comments

- **Merged:** `kaliluying/loom-t10-compaction` (`10cb63541ded4116837d4ecd7a141483d3c7f8cd`) -> `feat/loom-100x-performance` merge commit `59dfff1101ca5bceb7b4c9d8d5400296c58ba02e`.
- **Key improvements & invariants:**
  - Added **ADR 0352** amending ADR 0064 (cross-referencing ADR 0061), preserving the non-negotiable `hardLimit` guard and compaction lifecycle visibility.
  - Tiered observation aging folds stale large tool outputs into compact handles with lossless CAS/Artifact reread references.
  - Off-critical-path speculative pre-compaction triggers at 70% budget with O(1) (<5 ms) atomic swap at 90%, safe stale-candidate invalidation, and abort/shutdown disposal.
  - Cache-friendly stable prompt prefix layout keeps system instructions and tool schemas ahead of volatile metadata.
- **Verification:**
  - `pnpm --filter @loom/agent-runtime build`: passed.
  - `pnpm --filter @loom/agent-runtime test`: 123 files / 1611 tests passed (7.77s).
  - `node --test scripts/perf/harness.test.mjs`: 7/7 passed (1.5s).
  - `pnpm check:architecture`: passed (`runtime.ts` flat at `3418 LOC`, 42 new source files, none > 800 LOC).
  - `pnpm check:type-escapes`: passed (`as unknown as: 129`, `as any: 742`).
  - `pnpm lint:biome`: passed (1279 files, 0 issues).
- **Code-review closure (`kaliluying/loom-review-fixes` `7b9925a` -> merge `3973abe`):**
  - Wired `observation-aging` + strict CAS `ReadObservation` reread tool in production.
  - Wired cache-friendly `prompt-prefix-layout` helper into system transcript assembly.
  - Cached `compactionHost` identity and wired `disposeSpeculativeCompaction` / `invalidateSpeculativeCompaction` lifecycle cleanup.
  - Added `packages/agent-runtime/src/ticket-10-wiring.test.ts`; full `@loom/agent-runtime` suite now 127 files / 1736 tests passed.
