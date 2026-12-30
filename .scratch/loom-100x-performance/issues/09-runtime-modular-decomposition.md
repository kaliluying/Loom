# 09: Agent Runtime Modular Decomposition (Expand-Contract)

Spec: [spec.md](../spec.md)
Blocked by: 01
Status: done

**What to build:** Safely decompose the monolithic Agent Runtime module (`runtime.ts`, 7,161 LOC) via expand-contract refactoring into cohesive, well-typed modules for Context/Compaction, Tool Scheduling, Session Persistence/Transport, and Subagent Coordination while maintaining 100% external behavioral equivalence and ratcheting down `docs/architecture/hotspots.json`.

## Acceptance criteria

- [x] New focused modules (each under 800 LOC, targeting <500 LOC) cleanly own Context/Compaction, Tool Scheduling, Session Persistence/Transport, and Subagent Coordination behind explicit interfaces.
- [x] The runtime entry point remains a thin orchestrator wiring those modules together without circular dependencies or duplicated state.
- [x] Structural refactor preserves 100% external behavior, event ordering, cancellation, lease fencing, and error semantics (verified by existing full `agent-runtime` test suite and differential checks).
- [x] `docs/architecture/hotspots.json` ratchet baseline for `runtime.ts` is reduced substantially and `pnpm check:architecture` passes with zero new hotspots or type escapes.

## Comments

- **Merged:** `kaliluying/loom-t09-runtime` (`a6fa99e105fd84906182064151a802ba47e51620`) -> `feat/loom-100x-performance` merge commit `38f93f971207e2dfceb1a3c950af05d40bb0cdd6`.
- **Key improvements:**
  - `packages/agent-runtime/src/runtime.ts` decomposed from `7161 -> 3418 LOC` with 13 focused `<800 LOC` modules extracted.
  - `docs/architecture/hotspots.json` ratchet lowered accordingly.
  - Eliminated 2 `as unknown as` type escapes (`131 -> 129`, baselined files `56 -> 55`).
- **Verification:**
  - `pnpm --filter @loom/agent-runtime build`: passed.
  - `pnpm --filter @loom/agent-runtime test`: 120 files / 1601 tests passed (6.90s).
  - `pnpm check:architecture`: passed (34 new source files, none > 800 LOC).
  - `pnpm check:type-escapes`: passed (`as unknown as: 129`, `as any: 742`).
  - `pnpm lint:biome`: passed (1272 files, 0 issues).
