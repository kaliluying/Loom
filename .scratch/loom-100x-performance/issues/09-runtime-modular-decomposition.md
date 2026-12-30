# 09: Agent Runtime Modular Decomposition (Expand-Contract)

Spec: [spec.md](../spec.md)
Blocked by: 01
Status: ready-for-agent

**What to build:** Safely decompose the monolithic Agent Runtime module (`runtime.ts`, 7,161 LOC) via expand-contract refactoring into cohesive, well-typed modules for Context/Compaction, Tool Scheduling, Session Persistence/Transport, and Subagent Coordination while maintaining 100% external behavioral equivalence and ratcheting down `docs/architecture/hotspots.json`.

## Acceptance criteria

- [ ] New focused modules (each under 800 LOC, targeting <500 LOC) cleanly own Context/Compaction, Tool Scheduling, Session Persistence/Transport, and Subagent Coordination behind explicit interfaces.
- [ ] The runtime entry point remains a thin orchestrator wiring those modules together without circular dependencies or duplicated state.
- [ ] Structural refactor preserves 100% external behavior, event ordering, cancellation, lease fencing, and error semantics (verified by existing full `agent-runtime` test suite and differential checks).
- [ ] `docs/architecture/hotspots.json` ratchet baseline for `runtime.ts` is reduced substantially and `pnpm check:architecture` passes with zero new hotspots or type escapes.

## Comments
